package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"galopin/internal/backend"
	"galopin/internal/localmcp"
)

// TestMain lets this test binary be the galopin an entry starts.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == toolsMCPCommand {
		if err := runToolsMCP(os.Args[2:]); err != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// cereaSource is a running galopin's endpoint with one Cerea connector.
type cereaSource struct{}

func (cereaSource) Tools(context.Context) []localmcp.Tool {
	return []localmcp.Tool{{Name: "mail-search", Description: "Search mail.", Meta: map[string]any{localmcp.SourceMetaKey: localmcp.SourceCerea}}}
}
func (cereaSource) Call(context.Context, string, json.RawMessage) (string, error) {
	return "found", nil
}

// toolNames starts command as an agent would and lists its tools.
func toolNames(t *testing.T, command []string, env []string) (*mcp.ClientSession, []string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	c := exec.Command(command[0], command[1:]...)
	c.Env, c.Stderr = env, os.Stderr
	s, err := mcp.NewClient(&mcp.Implementation{Name: "t", Version: "0"}, nil).Connect(ctx, &mcp.CommandTransport{Command: c}, nil)
	if err != nil {
		t.Fatalf("%v: %v", command, err)
	}
	t.Cleanup(func() { _ = s.Close() })
	res, err := s.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, tool := range res.Tools {
		names = append(names, tool.Name)
	}
	return s, names
}

// terminalEnv is this environment without the mark of a session of galopin's.
func terminalEnv() []string {
	return slices.DeleteFunc(os.Environ(), func(kv string) bool { return strings.HasPrefix(kv, backend.SessionEnv+"=") })
}

// The command an entry starts: show_user with galopin stopped, Cerea's
// connectors from the running one, and nothing in a session of galopin's.
func TestTheToolsCommand(t *testing.T) {
	if os.Getenv(backend.SessionEnv) != "" || inGalopinSession() {
		t.Skip("run from inside a galopin session")
	}
	_, state := usersHome(t)
	program, args, err := toolsEntryCommand(state)
	if err != nil {
		t.Fatal(err)
	}
	command := append([]string{program}, args...)

	// Nothing is listening: no wait, and show_user still answers.
	writeFile(t, filepath.Join(state, localAgentsFileName), `{"port":1,"secret":"s3cret","localConnectors":true}`)
	start := time.Now()
	s, names := toolNames(t, command, terminalEnv())
	if !slices.Equal(names, []string{showUserTool}) || time.Since(start) > 5*time.Second {
		t.Errorf("stopped galopin: %v after %s", names, time.Since(start))
	}
	res, err := s.CallTool(context.Background(), &mcp.CallToolParams{Name: showUserTool, Arguments: map[string]any{"path": "a"}})
	if err != nil || res.IsError || res.Content[0].(*mcp.TextContent).Text != showUserTerminal {
		t.Errorf("show_user: %+v %v", res, err)
	}

	srv := httptest.NewServer(localmcp.Handler("s3cret", cereaSource{}, "t"))
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	body, _ := json.Marshal(localAgentsConfig{Port: port, Secret: "s3cret", LocalConnectors: true})
	writeFile(t, filepath.Join(state, localAgentsFileName), string(body))
	s, names = toolNames(t, command, terminalEnv())
	if !slices.Contains(names, "mail-search") || !slices.Contains(names, showUserTool) {
		t.Errorf("running galopin: %v", names)
	}
	res, err = s.CallTool(context.Background(), &mcp.CallToolParams{Name: "mail-search"})
	if err != nil || res.IsError || res.Content[0].(*mcp.TextContent).Text != "found" {
		t.Errorf("forwarded call: %+v %v", res, err)
	}

	marked := append(terminalEnv(), backend.SessionEnv+"=1")
	if _, names = toolNames(t, command, marked); len(names) != 0 {
		t.Errorf("in a session of galopin's: %v", names)
	}
	// An agent that passes its servers none of its environment.
	shell := append([]string{"/bin/sh", "-c", `env -i HOME="$HOME" PATH="$PATH" "$@"; exit $?`, "sh"}, command...)
	if _, names = toolNames(t, shell, marked); len(names) != 0 {
		t.Errorf("behind an agent that drops the environment: %v", names)
	}
	if _, names = toolNames(t, shell, terminalEnv()); len(names) == 0 {
		t.Error("the same behind no agent offers nothing")
	}
}

// With galopin running, this computer's connectors are the ones it runs, with
// the service's environment; stopped, the command runs them itself.
func TestTheToolsCommandTakesConnectorsFromTheRunningGalopin(t *testing.T) {
	srv := httptest.NewServer(localmcp.Handler("s3cret", ownSource{}, "t"))
	src := &launchSource{local: &localAgentSource{showUser: true}, whole: true,
		upstream: &upstreamEndpoint{url: srv.URL + localmcp.Path, secret: "s3cret"}}
	ctx := context.Background()
	var names []string
	for _, tool := range src.Tools(ctx) {
		names = append(names, tool.Name)
	}
	if !slices.Equal(names, []string{showUserTool, "disk-read"}) {
		t.Fatalf("running: %v", names)
	}
	if got, err := src.Call(ctx, "disk-read", nil); err != nil || got != "from the service" {
		t.Fatalf("call = %q, %v", got, err)
	}
	srv.Close()
	if _, err := src.Call(ctx, "disk-read", nil); err == nil || strings.Contains(err.Error(), "Cerea") {
		t.Errorf("stopped: %v", err)
	}
}

// ownSource is a running galopin with one connector of the computer's.
type ownSource struct{}

func (ownSource) Tools(context.Context) []localmcp.Tool {
	return []localmcp.Tool{{Name: showUserTool}, {Name: "disk-read"}}
}
func (ownSource) Call(context.Context, string, json.RawMessage) (string, error) {
	return "from the service", nil
}
