package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"galopin/internal/localmcp"
	"galopin/internal/mcpconn"
)

// connectorsWithASilentOne is a state dir whose mcp.json has one connector that
// answers and one that never does.
func connectorsWithASilentOne(t *testing.T) string {
	t.Helper()
	_, state := usersHome(t)
	body, _ := json.Marshal(map[string]any{"mcpServers": map[string]any{
		"a-silent": map[string]any{"command": "/bin/sh", "args": []string{"-c", "exec cat >/dev/null"}},
		"b-good":   map[string]any{"command": os.Args[0], "env": map[string]string{"MCPFAKE_SERVER": "1"}},
	}})
	writeFile(t, filepath.Join(state, "mcp.json"), string(body))
	t.Setenv("GALOPIN_MCP_CONFIG", "")
	return state
}

// The endpoint's listing does not wait for a connector that does not answer.
func TestASilentConnectorDoesNotHoldTheOthers(t *testing.T) {
	state := connectorsWithASilentOne(t)
	hub := mcpconn.New(mcpconn.Config{Path: filepath.Join(state, "mcp.json"), StateDir: state, Lookup: os.LookupEnv})
	t.Cleanup(hub.Shutdown)
	src := &localAgentSource{hub: hub}
	for range 2 {
		start := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), toolsListLimit)
		names := listedNames(src.Tools(ctx))
		cancel()
		if !slices.Contains(names, "b-good-read_file") || time.Since(start) > connectorListLimit+2*time.Second {
			t.Fatalf("%v after %s", names, time.Since(start))
		}
	}
}

func listedNames(tools []localmcp.Tool) (names []string) {
	for _, tool := range tools {
		names = append(names, tool.Name)
	}
	return names
}

// The command, with galopin stopped and running: the good connector's tools in
// time, and it ends when its input does, whatever is still waiting.
func TestTheToolsCommandWithASilentConnector(t *testing.T) {
	if inGalopinSession() {
		t.Skip("run from inside a galopin session")
	}
	state := connectorsWithASilentOne(t)
	program, args, err := toolsEntryCommand(state)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(state, localAgentsFileName), `{"port":1,"secret":"s3cret","localConnectors":true}`)
	start := time.Now()
	_, names := toolNames(t, append([]string{program}, args...), terminalEnv())
	if !slices.Contains(names, "b-good-read_file") || time.Since(start) > toolsListLimit+2*time.Second {
		t.Fatalf("%v after %s", names, time.Since(start))
	}

	// asked, and its input closed at once: it ends
	cmd := exec.Command(program, args...)
	cmd.Env, cmd.Stdout = terminalEnv(), io.Discard
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(in, strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`, ""}, "\n"))
	time.Sleep(500 * time.Millisecond)
	_ = in.Close()
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		_ = cmd.Process.Kill()
		t.Error("it did not end when its input did")
	}
}

// A listing is answered at its limit though what lists never returns.
func TestTheToolsCommandAnswersAtItsLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	release := make(chan struct{})
	defer close(release)
	start := time.Now()
	got := boundedSource{Source: stuckSource{release}}.Tools(ctx)
	if time.Since(start) > 3*time.Second || !slices.Equal(listedNames(got), []string{showUserTool}) {
		t.Fatalf("%v after %s", got, time.Since(start))
	}
}

type stuckSource struct{ release chan struct{} }

func (s stuckSource) Tools(context.Context) []localmcp.Tool { <-s.release; return nil }
func (s stuckSource) Call(context.Context, string, json.RawMessage) (string, error) {
	<-s.release
	return "", nil
}

// A listing that ends at the deadline hands over what it has.
func TestTheToolsCommandOffersWhatWasListedAtItsLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if got := (boundedSource{Source: partialSource{}}).Tools(ctx); !slices.Equal(listedNames(got), []string{"listed"}) {
		t.Fatalf("%v", got)
	}
}

type partialSource struct{ stuckSource }

func (partialSource) Tools(ctx context.Context) []localmcp.Tool {
	<-ctx.Done()
	time.Sleep(100 * time.Millisecond)
	return []localmcp.Tool{{Name: "listed"}}
}

// A running galopin that did not answer is not asked again in the same listing,
// and the listing's age counts from its end.
func TestTheRunningGalopinIsAskedOnce(t *testing.T) {
	var asked atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked.Add(1)
		time.Sleep(300 * time.Millisecond)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()
	src := &launchSource{local: &localAgentSource{showUser: true}, whole: true,
		upstream: &upstreamEndpoint{url: srv.URL + localmcp.Path, secret: "s"}}
	start := time.Now()
	snap := src.current(context.Background(), false)
	if asked.Load() != 1 || snap.upErr == nil || snap.at.Sub(start) < 300*time.Millisecond {
		t.Fatalf("asked %d times, %v, at %s", asked.Load(), snap.upErr, snap.at.Sub(start))
	}
}

// The first listing of 'galopin launch' waits longer for a connector that is
// slow to start.
func TestLaunchWaitsForASlowConnector(t *testing.T) {
	_, state := usersHome(t)
	body, _ := json.Marshal(map[string]any{"mcpServers": map[string]any{"slow": map[string]any{
		"command": "/bin/sh", "args": []string{"-c", `sleep 6; exec "$0"`, os.Args[0]}, "env": map[string]string{"MCPFAKE_SERVER": "1"}}}})
	writeFile(t, filepath.Join(state, "mcp.json"), string(body))
	t.Setenv("GALOPIN_MCP_CONFIG", "")
	ls := &launchSession{stateDir: state, logf: t.Logf}
	c := ls.startLaunchConnectors(context.Background())
	defer c.close()
	select {
	case <-c.ready:
	case <-time.After(40 * time.Second):
		t.Fatal("the first listing did not end")
	}
	// what that first one found
	c.src.mu.Lock()
	defer c.src.mu.Unlock()
	if names := listedNames(c.src.snap.tools); !slices.Contains(names, "slow-read_file") {
		t.Fatalf("%v", names)
	}
}
