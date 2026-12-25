package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"galopin/internal/mcpconn"
)

// A real @playwright/mcp under galopin's own hub (ADR 0144), started as 'browser mcp-launch' starts
// it for the desktop app: attached to a running browser through a unix socket. A plain pipe to a
// headless Chromium stands in for the app. It needs the pinned package installed (`npm ci` against
// internal/pwmcp) and a Chromium:
//
//	GALOPIN_PLAYWRIGHT_MCP_DIR=<install dir containing node_modules>
//	GALOPIN_PLAYWRIGHT_CHROMIUM=<chromium executable>
//
// Skipped otherwise, like the other tests that need a real runtime.
func TestPlaywrightMCPRealServerUnderTheHubWithTheCeiling(t *testing.T) {
	dir := os.Getenv("GALOPIN_PLAYWRIGHT_MCP_DIR")
	if dir == "" {
		t.Skip("GALOPIN_PLAYWRIGHT_MCP_DIR is not set")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("no node")
	}
	chromium := os.Getenv("GALOPIN_PLAYWRIGHT_CHROMIUM")
	if chromium == "" {
		t.Skip("GALOPIN_PLAYWRIGHT_CHROMIUM is not set")
	}
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html><title>Cerea page</title><h1>Timesheet</h1><a href="/x">Other</a><button>Count</button>`)
	}))
	defer site.Close()

	state := t.TempDir()
	p := pathsFor(state)
	p.pwCLI = filepath.Join(dir, "node_modules", "@playwright", "mcp", "cli.js")
	if _, err := os.Stat(p.pwCLI); err != nil {
		t.Skipf("@playwright/mcp is not installed in %s", dir)
	}
	// What galopin's launcher runs: its argument list and the endpoint in the environment.
	connectFile := filepath.Join(state, "cdp-endpoint")
	if err := os.WriteFile(connectFile, []byte(standInApp(t, chromium)), 0o600); err != nil {
		t.Fatal(err)
	}
	info, _ := json.Marshal(playwrightInfo{Node: node, ConnectFile: connectFile})
	if err := os.MkdirAll(p.dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.pwInfo, info, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(pathsFor(state).pwCLI), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(p.pwCLI, pathsFor(state).pwCLI); err != nil {
		t.Fatal(err)
	}
	var argv []string
	env := map[string]string{}
	cwd, _ := os.Getwd()
	launch := realBrowserEnv()
	launch.stateDir = state
	launch.exec = func(_ string, args, envv []string) error {
		argv = args
		for _, kv := range envv {
			if v, ok := strings.CutPrefix(kv, "PLAYWRIGHT_MCP_CDP_ENDPOINT="); ok {
				env["PLAYWRIGHT_MCP_CDP_ENDPOINT"] = v
			}
		}
		return nil
	}
	err = playwrightLaunch(launch, browserFlags{connectFile: connectFile})
	_ = os.Chdir(cwd)
	if err != nil {
		t.Fatal(err)
	}
	// The symlink resolves to the installed package, where its own dependencies are.
	argv[1] = p.pwCLI
	entry := browserEntry{Command: argv[0], Args: argv[1:], Env: env, AllowedTools: playwrightTools, Cwd: pathsFor(state).pwOut}
	raw, _ := json.Marshal(entry)
	mcpPath := filepath.Join(state, "mcp.json")
	if _, err := editMcpServers(mcpPath, playwrightConnectorName, raw); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cfg := mcpconn.Config{Path: mcpPath, StateDir: state, Lookup: os.LookupEnv, Logf: func(string, ...any) {},
		ServerLimits: map[string]int{playwrightConnectorName: 1}, KeepAlive: map[string]bool{playwrightConnectorName: true}}

	// initialize + tools/list through the ceiling: the three refused tools are not offered.
	res, err := mcpconn.Check(ctx, cfg, playwrightConnectorName)
	if err != nil {
		t.Fatal(err)
	}
	if res.ServerName != "Playwright" || len(res.Tools) != len(playwrightTools) {
		t.Fatalf("%s %s: %v", res.ServerName, res.ServerVersion, res.Tools)
	}
	for _, refused := range playwrightRefused {
		if contains(res.Tools, refused) {
			t.Errorf("%s is offered", refused)
		}
	}
	for _, want := range playwrightTools {
		if !contains(res.Tools, want) {
			t.Errorf("%s is missing from the server's tools: the pin moved?", want)
		}
	}

	// navigate and snapshot through the hub's channel.
	in := make(chan []byte, 32)
	cfg.Send = func(_ string, m []byte) error { in <- m; return nil }
	cfg.Closed = func(string, string, *string) {}
	cfg.Audit = func(string, string, string) {}
	h := mcpconn.New(cfg)
	id, oerr := h.Open(ctx, playwrightConnectorName)
	if oerr != nil {
		t.Fatal(oerr)
	}
	defer h.Shutdown()
	next := 0
	call := func(method, params string) json.RawMessage {
		next++
		h.Message(id, []byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":%q,"params":%s}`, next, method, params)))
		for {
			select {
			case m := <-in:
				var r struct {
					ID     int             `json:"id"`
					Result json.RawMessage `json:"result"`
					Error  *struct {
						Message string `json:"message"`
					} `json:"error"`
				}
				if json.Unmarshal(m, &r) != nil || r.ID != next {
					continue
				}
				if r.Error != nil {
					return json.RawMessage(`{"error":` + fmt.Sprintf("%q", r.Error.Message) + `}`)
				}
				return r.Result
			case <-ctx.Done():
				t.Fatalf("%s: %v", method, ctx.Err())
			}
		}
	}
	call("initialize", `{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}`)
	h.Message(id, []byte(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	nav := string(call("tools/call", fmt.Sprintf(`{"name":"browser_navigate","arguments":{"url":%q}}`, site.URL+"/")))
	if !strings.Contains(nav, "Cerea page") {
		t.Errorf("navigate: %s", nav)
	}
	snap := string(call("tools/call", `{"name":"browser_snapshot","arguments":{}}`))
	for _, want := range []string{"Timesheet", `link \"Other\"`, `button \"Count\"`, "ref=e"} {
		if !strings.Contains(snap, want) {
			t.Errorf("snapshot lacks %q: %s", want, snap)
		}
	}
	// A tool outside the ceiling is refused by the hub, not run.
	denied := string(call("tools/call", `{"name":"browser_run_code_unsafe","arguments":{"code":"async (page) => 1"}}`))
	if !strings.Contains(denied, "error") && !strings.Contains(denied, "isError") {
		t.Errorf("browser_run_code_unsafe was not refused: %s", denied)
	}
}

// standInApp starts a headless Chromium and a unix socket that pipes to its debugging port: what
// the desktop app's bridge is to Playwright. It returns the ws+unix endpoint.
func standInApp(t *testing.T, chromium string) string {
	t.Helper()
	// Not t.TempDir: the browser's own child processes can still be writing when the test ends.
	profile, err := os.MkdirTemp("", "cdp-profile")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(profile) })
	cmd := exec.Command(chromium, "--headless=new", "--no-sandbox", "--remote-debugging-port=0", "--user-data-dir="+profile, "about:blank")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _, _ = cmd.Process.Wait() })
	var port, path string
	for start := time.Now(); ; time.Sleep(50 * time.Millisecond) {
		b, err := os.ReadFile(filepath.Join(profile, "DevToolsActivePort"))
		if lines := strings.Split(string(b), "\n"); err == nil && len(lines) == 2 {
			port, path = lines[0], lines[1]
			break
		}
		if time.Since(start) > 30*time.Second {
			t.Fatal("Chromium did not start")
		}
	}
	dir, err := os.MkdirTemp("", "cdp")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	ln, err := net.Listen("unix", filepath.Join(dir, "s"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			in, err := ln.Accept()
			if err != nil {
				return
			}
			out, err := net.Dial("tcp", "127.0.0.1:"+port)
			if err != nil {
				_ = in.Close()
				continue
			}
			go func() { _, _ = io.Copy(out, in); _ = out.Close() }()
			go func() { _, _ = io.Copy(in, out); _ = in.Close() }()
		}
	}()
	return "ws+unix://" + ln.Addr().String() + ":" + path
}
