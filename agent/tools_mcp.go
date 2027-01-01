package main

// The command an agent's own settings start for Cerea's tools (usertools.go):
// `galopin tools-mcp`, an MCP server on stdin and stdout. The entry holds no
// secret: this process reads the endpoint's from galopin's state, asks who
// answers the port first, and forwards, as `galopin launch` does
// (launch_connectors.go). This computer's connectors come from it too, so that
// mcp.json's variables hold what they hold for the service. With galopin stopped
// it still offers show_user and runs those connectors itself, with the
// environment the agent gave it. Inside a session galopin started it offers
// nothing: that session has its own tools, under Plan, Ask and Allow.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"galopin/internal/backend"
	"galopin/internal/localmcp"
)

// toolsMCPCommand is the hidden subcommand the entry names.
const toolsMCPCommand = "tools-mcp"

// toolsListLimit bounds a listing: an agent waits for it before it starts.
const toolsListLimit = 8 * time.Second

// listGrace is how long a source has, past that, to hand over what it listed.
const listGrace = 500 * time.Millisecond

// toolsProgram is the galopin an entry starts: the path a service would run,
// which an upgrade replaces in place. A variable for the tests.
var toolsProgram = setupGalopinPath

// toolsEntryCommand is what an entry runs.
func toolsEntryCommand(stateDir string) (program string, args []string, err error) {
	program, err = toolsProgram()
	if err != nil {
		return "", nil, err
	}
	if stateDir, err = filepath.Abs(stateDir); err != nil {
		return "", nil, err
	}
	return program, []string{toolsMCPCommand, "--state-dir", stateDir}, nil
}

// noTools is a Source with nothing on offer.
type noTools struct{ localAgentSource }

func (*noTools) Tools(context.Context) []localmcp.Tool { return nil }

// boundedSource answers at the deadline whatever the call is doing.
type boundedSource struct{ localmcp.Source }

func (b boundedSource) Tools(ctx context.Context) []localmcp.Tool {
	ctx, cancel := context.WithTimeout(ctx, toolsListLimit)
	defer cancel()
	got := make(chan []localmcp.Tool, 1)
	go func() { got <- b.Source.Tools(ctx) }()
	select {
	case tools := <-got:
		return tools
	case <-ctx.Done():
	}
	select { // it heeds ctx and hands over what it listed, or it is left
	case tools := <-got:
		return tools
	case <-time.After(listGrace):
		return (&localAgentSource{showUser: true}).Tools(ctx)
	}
}

func (b boundedSource) Call(ctx context.Context, name string, args json.RawMessage) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, connectorCallLimit)
	defer cancel()
	type result struct {
		text string
		err  error
	}
	got := make(chan result, 1)
	go func() {
		text, err := b.Source.Call(ctx, name, args)
		got <- result{text, err}
	}()
	select {
	case r := <-got:
		return r.text, r.err
	case <-ctx.Done():
		return "", errors.New("the tool did not answer in time")
	}
}

func runToolsMCP(args []string) error {
	fs := flagSetWithHelp(toolsMCPCommand, "Usage: galopin "+toolsMCPCommand+" [--state-dir PATH]\n")
	stateDir := fs.String("state-dir", "", "")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *stateDir == "" {
		creds, err := resolveCredsPath()
		if err != nil {
			return err
		}
		*stateDir = resolveStateDir("", creds)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if inGalopinSession() {
		return localmcp.ServeStdio(ctx, &noTools{}, agentVersion, os.Stdin)
	}
	src := &launchSource{local: &localAgentSource{showUser: true}, whole: true}
	if cfg, ok := readLocalAgentsConfig(*stateDir); ok {
		src.upstream = &upstreamEndpoint{url: cfg.URL(), secret: cfg.Secret}
		if cfg.LocalConnectors && !cfg.LocalConnectorsOff {
			if hub := ownConnectorsHub(*stateDir, logf); hub != nil {
				defer hub.Shutdown()
				src.local.hub = hub
			}
		}
	}
	// It ends when its input does, whatever is still waiting on a connector: the
	// server would otherwise wait for its calls to return.
	in, closed := io.Pipe()
	ended := make(chan struct{})
	go func() {
		_, _ = io.Copy(closed, os.Stdin)
		_ = closed.Close()
		close(ended)
	}()
	served := make(chan error, 1)
	go func() { served <- localmcp.ServeStdio(ctx, boundedSource{src}, agentVersion, in) }()
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
	case <-ended:
	}
	select {
	case err := <-served:
		return err
	case <-time.After(time.Second):
		return nil
	}
}

// inGalopinSession says an agent galopin started is what started this process:
// by the mark in the environment, and where the agent does not pass that on (an
// MCP client that hands its servers only a few variables), by the mark in an
// ancestor's. A terminal opened from Cerea carries none. It keeps a session from
// listing these tools next to its own; a process that wants to shed the marks
// can, so nothing rests on it.
func inGalopinSession() bool {
	if os.Getenv(backend.SessionEnv) != "" {
		return true
	}
	mark := backend.SessionEnv + "="
	for pid, n := os.Getppid(), 0; pid > 1 && n < 32; n++ {
		parent, env := processParent(pid)
		if slices.ContainsFunc(env, func(kv string) bool { return strings.HasPrefix(kv, mark) }) {
			return true
		}
		pid = parent
	}
	return false
}

// processParent is a process's parent and environment; 0 and nil where they
// cannot be read (Windows, or another user's process).
func processParent(pid int) (parent int, env []string) {
	switch runtime.GOOS {
	case "linux":
		dir := "/proc/" + strconv.Itoa(pid)
		stat, err := os.ReadFile(dir + "/stat")
		if err != nil {
			return 0, nil
		}
		// "pid (name) state ppid ...": the name may hold anything.
		f := strings.Fields(string(stat[strings.LastIndexByte(string(stat), ')')+1:]))
		if len(f) < 2 {
			return 0, nil
		}
		parent, _ = strconv.Atoi(f[1])
		body, _ := os.ReadFile(dir + "/environ")
		return parent, strings.Split(string(body), "\x00")
	case "darwin":
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		// -E appends the environment to the command, for one's own processes.
		out, err := exec.CommandContext(ctx, "/bin/ps", "-E", "-ww", "-o", "ppid=,command=", "-p", strconv.Itoa(pid)).Output()
		if err != nil {
			return 0, nil
		}
		f := strings.Fields(string(out))
		if len(f) == 0 {
			return 0, nil
		}
		parent, _ = strconv.Atoi(f[0])
		return parent, f[1:]
	}
	return 0, nil
}
