package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/mcpconn"
	"galopin/internal/pwmcp"
)

func pwEntry(t *testing.T, r *fakeBrowserRig) browserEntry {
	t.Helper()
	raw, ok := readServers(t, r.mcp)[playwrightConnectorName]
	if !ok {
		t.Fatalf("no %s entry: %v", playwrightConnectorName, readServers(t, r.mcp))
	}
	var e browserEntry
	if err := json.Unmarshal(raw, &e); err != nil {
		t.Fatal(err)
	}
	return e
}

func argAfter(args []string, flag string) string {
	for i, a := range args {
		if a == flag && i+1 < len(args) {
			return args[i+1]
		}
	}
	return ""
}

func TestPlaywrightSetupInstallsThePinnedLockedPackageAndIsIdempotent(t *testing.T) {
	r := newBrowserRig(t)
	if err := r.run(t, "setup", "--connect-file", r.appFile()); err != nil {
		t.Fatal(err)
	}
	p := pathsFor(r.state)
	if got, _ := os.ReadFile(filepath.Join(p.pwDir, "package-lock.json")); string(got) != string(pwmcp.Lock) {
		t.Error("the lockfile was not written")
	}
	var pkg struct {
		Dependencies map[string]string `json:"dependencies"`
	}
	if err := json.Unmarshal(pwmcp.PackageJSON, &pkg); err != nil {
		t.Fatal(err)
	}
	// A pin, not a range.
	if v := pkg.Dependencies["@playwright/mcp"]; v == "" || strings.ContainsAny(v, "^~*<>|x") {
		t.Errorf("@playwright/mcp must be pinned exactly: %q", v)
	}
	if !strings.Contains(string(pwmcp.Lock), "sha512-") {
		t.Error("the lock carries no integrity hashes")
	}
	npmRuns := 0
	for _, c := range r.calls {
		if strings.HasSuffix(c.name, "npm") {
			npmRuns++
			if c.args[0] != "ci" || c.dir != p.pwDir || !contains(c.args, "--ignore-scripts") || !contains(c.args, "--omit=dev") {
				t.Errorf("npm: %v in %s", c.args, c.dir)
			}
		}
	}
	if npmRuns != 1 {
		t.Errorf("npm ran %d times", npmRuns)
	}
	info, err := readPlaywrightInfo(p)
	if err != nil || info.ConnectFile != r.appFile() {
		t.Fatalf("%+v %v", info, err)
	}
	// Twice: nothing is installed again.
	if err := r.run(t, "setup", "--connect-file", r.appFile()); err != nil {
		t.Fatal(err)
	}
	npmRuns = 0
	for _, c := range r.calls {
		if strings.HasSuffix(c.name, "npm") {
			npmRuns++
		}
	}
	if npmRuns != 1 {
		t.Errorf("a second setup ran npm again (%d)", npmRuns)
	}
	if !strings.Contains(r.out.String(), "already installed") {
		t.Error(r.out.String())
	}
}

func TestPlaywrightSetupInstallsAgainWhenTheCLIIsGone(t *testing.T) {
	r := newBrowserRig(t)
	if err := r.run(t, "setup", "--connect-file", r.appFile()); err != nil {
		t.Fatal(err)
	}
	p := pathsFor(r.state)
	if err := os.Remove(p.pwCLI); err != nil {
		t.Fatal(err)
	}
	// package.json still says the pinned version.
	if err := r.run(t, "setup", "--connect-file", r.appFile()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(p.pwCLI); err != nil {
		t.Errorf("cli.js was not installed again: %v", err)
	}
}

func TestPlaywrightEngineFlagsAreChecked(t *testing.T) {
	r := newBrowserRig(t)
	for _, args := range [][]string{
		{"enable", "--engine", "selenium"},
		{"setup", "--bundled"},
		{"setup", "--connect-file", "relative/path"},
	} {
		if err := r.run(t, args...); err == nil {
			t.Errorf("%v accepted", args)
		}
	}
}

func TestBrowserStatusNamesTheEngine(t *testing.T) {
	r := newBrowserRig(t)
	rigWithLauncher(t, r)
	_ = os.WriteFile(r.mcp, []byte(`{"mcpServers":{"cerea-playwright":{"command":"node","args":["--user-data-dir","/x"],"description":"(managed by 'galopin browser')"}}}`), 0o600)
	if err := r.run(t, "status"); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"old browser:", noOwnBrowser} {
		if !strings.Contains(r.out.String(), want) {
			t.Errorf("status lacks %q:\n%s", want, r.out.String())
		}
	}
	_ = os.Remove(r.mcp)
	for _, sub := range []string{"setup", "enable"} {
		if err := r.run(t, sub, "--connect-file", r.appFile()); err != nil {
			t.Fatal(err)
		}
	}
	r.env.check = func(_ context.Context, cfg mcpconn.Config, name string) (*mcpconn.CheckResult, error) {
		if name != playwrightConnectorName {
			t.Errorf("checked %s", name)
		}
		return &mcpconn.CheckResult{ServerName: "Playwright", ServerVersion: "1.66.0", Tools: playwrightTools}, nil
	}
	r.out.Reset()
	if err := r.run(t, "status"); err != nil {
		t.Fatal(err)
	}
	out := r.out.String()
	for _, want := range []string{"browser:", "desktop app's browser panel", "@playwright/mcp " + playwrightMCPVersion(), "responding:", "yes (Playwright 1.66.0, 22 tools)"} {
		if !strings.Contains(out, want) {
			t.Errorf("status lacks %q:\n%s", want, out)
		}
	}
	// Missing core tools are an error.
	r.env.check = func(context.Context, mcpconn.Config, string) (*mcpconn.CheckResult, error) {
		return &mcpconn.CheckResult{Tools: []string{"browser_navigate"}}, nil
	}
	if err := r.run(t, "status"); err == nil {
		t.Error("a server without browser_snapshot passed")
	}
}

func TestPlaywrightIsNeverAnAgentSessionConnector(t *testing.T) {
	if !isBrowserConnector(playwrightConnectorName) || !isBrowserConnector(legacyBrowserConnectorName) || isBrowserConnector("notes") {
		t.Error("isBrowserConnector")
	}
}

// ---- the desktop app's own browser (ADR 0144): the launcher entry and mcp-launch ----

const fakeEndpoint = "ws+unix:///run/user/1000/cerea/bridge.sock:/cdp/SECRETSECRETSECRET"

type launched struct {
	cwd  string
	path string
	argv []string
	envv []string
}

func (l *launched) endpoint() string {
	for _, kv := range l.envv {
		if v, ok := strings.CutPrefix(kv, "PLAYWRIGHT_MCP_CDP_ENDPOINT="); ok {
			return v
		}
	}
	return ""
}

func rigWithLauncher(t *testing.T, r *fakeBrowserRig) *launched {
	t.Helper()
	got := &launched{}
	// mcp-launch changes the working directory; put it back when the test ends.
	orig, _ := os.Getwd()
	t.Cleanup(func() { _ = os.Chdir(orig) })
	r.env.executable = func() (string, error) { return "/opt/cerea/galopin", nil }
	r.env.exec = func(path string, argv, envv []string) error {
		got.path, got.argv, got.envv = path, argv, envv
		got.cwd, _ = os.Getwd()
		return nil
	}
	return got
}

func TestPlaywrightSetupInstallsOnlyTheMCPAndEnableWritesTheLauncherEntry(t *testing.T) {
	r := newBrowserRig(t)
	rigWithLauncher(t, r)
	cf := filepath.Join(r.state, "profile", "cdp-endpoint")
	if err := r.run(t, "setup", "--connect-file", cf); err != nil {
		t.Fatal(err)
	}
	info, err := readPlaywrightInfo(pathsFor(r.state))
	if err != nil || info.ConnectFile != cf {
		t.Fatalf("%+v %v", info, err)
	}
	// enable, with nothing said: the recorded connect file makes it the app's browser.
	if err := os.WriteFile(r.mcp, []byte(`{"mcpServers":{"cerea-browser":{"command":"old","description":"(managed by 'galopin browser')"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := r.run(t, "enable"); err != nil {
		t.Fatal(err)
	}
	e := pwEntry(t, r)
	if e.Command != "/opt/cerea/galopin" {
		t.Errorf("command %q", e.Command)
	}
	want := []string{"browser", "mcp-launch", "--connect-file", cf, "--state-dir", r.state}
	if strings.Join(e.Args, " ") != strings.Join(want, " ") {
		t.Errorf("args %v", e.Args)
	}
	if e.Cwd != pathsFor(r.state).pwOut {
		t.Errorf("the entry's cwd is %q, not the output folder", e.Cwd)
	}
	// It is a valid entry for galopin's own parser.
	entries, err := mcpconn.Load(r.mcp, func(string) (string, bool) { return "", false })
	if err != nil || len(entries) != 1 || entries[0].Invalid != "" || entries[0].Transport != mcpconn.TransportStdio {
		t.Fatalf("%+v %v", entries, err)
	}
	if _, still := readServers(t, r.mcp)[legacyBrowserConnectorName]; still {
		t.Error("cerea-browser was kept beside cerea-playwright: one browser at a time")
	}
	if len(e.AllowedTools) != len(playwrightTools) {
		t.Errorf("tools %v", e.AllowedTools)
	}
	for _, bad := range playwrightRefused {
		if contains(e.AllowedTools, bad) {
			t.Errorf("refused tool %s listed", bad)
		}
	}
	b, _ := os.ReadFile(r.mcp)
	if strings.Contains(string(b), "SECRET") || strings.Contains(string(b), "ws+unix") {
		t.Errorf("mcp.json carries the endpoint: %s", b)
	}
}

func TestPlaywrightDesktopIsDetectedFromTheAppsOwnBrowserSetup(t *testing.T) {
	r := newBrowserRig(t)
	rigWithLauncher(t, r)
	cf := filepath.Join(r.state, "profile", "cdp-endpoint")
	// the app's own setup records the connect file in playwright.json
	if err := r.run(t, "setup", "--connect-file", cf); err != nil {
		t.Fatal(err)
	}
	if err := r.run(t, "setup"); err != nil {
		t.Fatal(err)
	}
	if err := r.run(t, "enable"); err != nil {
		t.Fatal(err)
	}
	if got := argAfter(pwEntry(t, r).Args, "--connect-file"); got != cf {
		t.Errorf("connect file %q", got)
	}
}

func TestMcpLaunchReadsTheEndpointAtOpenAndNeverPrintsIt(t *testing.T) {
	r := newBrowserRig(t)
	got := rigWithLauncher(t, r)
	cf := filepath.Join(r.state, "cdp-endpoint")
	if err := r.run(t, "setup", "--connect-file", cf); err != nil {
		t.Fatal(err)
	}
	// no file yet (the app is not running): a plain message, no exec
	err := r.run(t, "mcp-launch", "--connect-file", cf)
	if err == nil || !strings.Contains(err.Error(), "open the app") || got.path != "" {
		t.Fatalf("%v %+v", err, got)
	}
	// the app starts and writes its endpoint; the launcher, run afterwards, uses the new secret
	for _, ep := range []string{fakeEndpoint, strings.Replace(fakeEndpoint, "SECRETSECRETSECRET", "SECOND", 1)} {
		r.out.Reset()
		if err := os.WriteFile(cf, []byte(ep+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := r.run(t, "mcp-launch", "--connect-file", cf); err != nil {
			t.Fatal(err)
		}
		p := pathsFor(r.state)
		if got.path != "/fake/bin/node" || got.argv[1] != p.pwCLI {
			t.Errorf("%+v", got)
		}
		if got.endpoint() != ep {
			t.Errorf("endpoint not in the environment: %v", got.envv)
		}
		for _, a := range got.argv {
			if strings.Contains(a, "SECRET") || strings.Contains(a, "ws+unix") || a == "--cdp-endpoint" {
				t.Errorf("argv (readable with ps) holds the endpoint: %v", got.argv)
			}
		}
		if want, _ := filepath.EvalSymlinks(p.pwOut); got.cwd != want {
			t.Errorf("the launcher's working directory is %q, not the output folder %q", got.cwd, want)
		}
		if argAfter(got.argv, "--output-dir") != p.pwOut || !contains(got.argv, "--no-webmcp") || contains(got.argv, "--caps") {
			t.Errorf("flags %v", got.argv)
		}
		if strings.Contains(r.out.String(), "SECRET") || strings.Contains(r.out.String(), "ws+unix") {
			t.Errorf("the endpoint was printed: %s", r.out.String())
		}
	}
	if st, err := os.Stat(pathsFor(r.state).pwOut); err != nil || st.Mode().Perm()&0o077 != 0 {
		t.Errorf("output folder: %v %v", st, err)
	}
}

func TestMcpLaunchRefusesAMalformedEndpointWithoutQuotingIt(t *testing.T) {
	r := newBrowserRig(t)
	got := rigWithLauncher(t, r)
	cf := filepath.Join(r.state, "cdp-endpoint")
	if err := r.run(t, "setup", "--connect-file", cf); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{"http://127.0.0.1:9222/devtools/browser/TOPSECRET", "ws+unix:///s:/cdp/TOPSECRET extra", ""} {
		_ = os.WriteFile(cf, []byte(body), 0o600)
		err := r.run(t, "mcp-launch", "--connect-file", cf)
		if err == nil || strings.Contains(err.Error(), "TOPSECRET") || got.path != "" {
			t.Errorf("%q: %v %+v", body, err, got)
		}
	}
	if err := r.run(t, "mcp-launch"); err == nil {
		t.Error("no --connect-file accepted")
	}
}
