package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/mcpconn"
)

type runCall struct {
	dir  string
	env  []string
	name string
	args []string
}

type fakeBrowserRig struct {
	env   *browserEnv
	out   *bytes.Buffer
	calls []runCall
	state string
	mcp   string
	// nodeVersion is what node --version prints.
	nodeVersion string
	hasNPM      bool
	hasNode     bool
}

func newBrowserRig(t *testing.T) *fakeBrowserRig {
	t.Helper()
	r := &fakeBrowserRig{out: &bytes.Buffer{}, state: t.TempDir(), nodeVersion: "v24.22.2", hasNPM: true, hasNode: true}
	r.mcp = filepath.Join(r.state, "mcp.json")
	r.env = &browserEnv{
		stateDir: r.state,
		mcpPath:  r.mcp,
		goos:     "linux",
		getenv:   func(string) string { return "" },
		lookPath: func(name string) (string, error) {
			if (name == "node" && r.hasNode) || (name == "npm" && r.hasNPM) {
				return "/fake/bin/" + name, nil
			}
			return "", errors.New("not found")
		},
		run: func(_ context.Context, dir string, env []string, name string, args ...string) ([]byte, error) {
			r.calls = append(r.calls, runCall{dir, env, name, args})
			switch {
			case len(args) == 1 && args[0] == "--version":
				return []byte(r.nodeVersion + "\n"), nil
			case len(args) > 0 && args[0] == "ci" && strings.HasSuffix(name, "npm"):
				pkg := filepath.Join(dir, "node_modules", "playwright-core")
				_ = os.MkdirAll(pkg, 0o755)
				_ = os.WriteFile(filepath.Join(pkg, "package.json"), []byte(`{"version":"1.65.2"}`), 0o644)
				mcp := filepath.Join(dir, "node_modules", "@playwright", "mcp")
				_ = os.MkdirAll(mcp, 0o755)
				_ = os.WriteFile(filepath.Join(mcp, "cli.js"), []byte("//"), 0o644)
				_ = os.WriteFile(filepath.Join(mcp, "package.json"), []byte(`{"version":"`+playwrightMCPVersion()+`"}`), 0o644)
				return nil, nil
			}
			return nil, nil
		},
		check: func(_ context.Context, cfg mcpconn.Config, name string) (*mcpconn.CheckResult, error) {
			return &mcpconn.CheckResult{ServerName: "Playwright", ServerVersion: "0.0.87", Tools: playwrightTools}, nil
		},
		out: r.out,
	}
	return r
}

func (r *fakeBrowserRig) run(t *testing.T, args ...string) error {
	t.Helper()
	return runBrowserWith(context.Background(), r.env, args)
}

func readServers(t *testing.T, path string) map[string]json.RawMessage {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var top struct {
		Servers map[string]json.RawMessage `json:"mcpServers"`
	}
	if err := json.Unmarshal(b, &top); err != nil {
		t.Fatalf("%v\n%s", err, b)
	}
	return top.Servers
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// appFile is where the desktop app writes its browser's endpoint.
func (r *fakeBrowserRig) appFile() string { return filepath.Join(r.state, "cdp-endpoint") }

func TestBrowserSetupRefusesWithoutNodeOrWithAnOldOne(t *testing.T) {
	r := newBrowserRig(t)
	r.hasNode = false
	err := r.run(t, "setup", "--connect-file", r.appFile())
	if err == nil || !strings.Contains(err.Error(), "Node.js is not installed") || !strings.Contains(err.Error(), "nothing system-wide") {
		t.Fatalf("%v", err)
	}
	if len(r.calls) != 0 {
		t.Error("something ran")
	}
	r = newBrowserRig(t)
	r.nodeVersion = "v22.17.0"
	if err := r.run(t, "setup", "--connect-file", r.appFile()); err == nil || !strings.Contains(err.Error(), "too old") || !strings.Contains(err.Error(), "22.18") {
		t.Fatalf("%v", err)
	}
	r = newBrowserRig(t)
	r.hasNPM = false
	if err := r.run(t, "setup", "--connect-file", r.appFile()); err == nil || !strings.Contains(err.Error(), "npm is not installed") {
		t.Fatalf("%v", err)
	}
}

func TestBrowserSetupAndEnableNeedTheDesktopAppsConnectFile(t *testing.T) {
	for _, args := range [][]string{
		{"setup"}, {"enable"}, {"setup", "--engine", "playwright"}, {"enable", "--headless"},
		{"enable", "--headed", "--no-sandbox"},
	} {
		r := newBrowserRig(t)
		// An older galopin's standalone set-up records no connect file.
		p := pathsFor(r.state)
		_ = os.MkdirAll(p.dir, 0o700)
		_ = os.WriteFile(p.pwInfo, []byte(`{"node":"/fake/bin/node","browser":"chromium","sandbox":true}`), 0o600)
		err := r.run(t, args...)
		if err == nil || err.Error() != noOwnBrowser {
			t.Errorf("%v: %v", args, err)
		}
		if len(r.calls) != 0 {
			t.Errorf("%v ran %v", args, r.calls)
		}
		if _, err := os.Stat(r.mcp); err == nil {
			t.Errorf("%v wrote mcp.json", args)
		}
	}
}

func TestBrowserEnableLeavesAnInvalidMcpJsonAlone(t *testing.T) {
	r := newBrowserRig(t)
	if err := r.run(t, "setup", "--connect-file", r.appFile()); err != nil {
		t.Fatal(err)
	}
	r.env.executable = func() (string, error) { return "/opt/cerea/galopin", nil }
	_ = os.WriteFile(r.mcp, []byte(`{not json`), 0o600)
	if err := r.run(t, "enable"); err == nil || !strings.Contains(err.Error(), "left alone") {
		t.Fatalf("%v", err)
	}
	if b, _ := os.ReadFile(r.mcp); string(b) != "{not json" {
		t.Error("the file was changed")
	}
}

func TestBrowserUnknownSubcommandAndExtraArguments(t *testing.T) {
	r := newBrowserRig(t)
	if err := r.run(t, "frobnicate"); err == nil {
		t.Error("unknown subcommand accepted")
	}
	if err := r.run(t, "status", "extra"); err == nil {
		t.Error("extra argument accepted")
	}
}

func TestBrowserNodeVersions(t *testing.T) {
	for _, tc := range []struct {
		v  string
		ok bool
	}{{"v22.17.9", false}, {"v22.18.0", true}, {"v22.22.1", true}, {"v23.0.0", true}, {"v24.22.2", true}, {"v20.19.0", false}, {"v18.19.0", false}, {"garbage", false}} {
		if nodeOK(tc.v) != tc.ok {
			t.Errorf("nodeOK(%q) = %v", tc.v, !tc.ok)
		}
	}
}

// Released desktop apps (v0.94 to v0.98) run exactly these, with --creds for a second profile; older
// ones also passed --engine playwright.
func TestBrowserAcceptsWhatReleasedDesktopAppsPass(t *testing.T) {
	r := newBrowserRig(t)
	r.env.executable = func() (string, error) { return "/opt/cerea/galopin", nil }
	creds := filepath.Join(r.state, "credentials.json")
	for _, args := range [][]string{
		{"setup", "--creds", creds, "--connect-file", r.appFile()},
		{"enable", "--creds", creds, "--connect-file", r.appFile()},
		{"setup", "--engine", "playwright", "--connect-file", r.appFile()},
		{"enable", "--engine", "playwright", "--connect-file", r.appFile()},
	} {
		if err := r.run(t, args...); err != nil {
			t.Errorf("%v: %v", args, err)
		}
	}
	for _, e := range []string{"cerea", "selenium"} {
		err := r.run(t, "enable", "--engine", e)
		if err == nil || !strings.Contains(err.Error(), "is not known") || !strings.Contains(err.Error(), e) {
			t.Errorf("--engine %s: %v", e, err)
		}
	}
}

func TestBrowserDisableRemovesBothEntriesAndKeepsTheProfiles(t *testing.T) {
	r := newBrowserRig(t)
	p := pathsFor(r.state)
	_ = os.WriteFile(r.mcp, []byte(`{"mcpServers":{"notes":{"command":"x"},"cerea-browser":{"command":"n"},"cerea-playwright":{"command":"n"}}}`), 0o600)
	for _, d := range []string{p.pwProfile, p.oldProfile} {
		_ = os.MkdirAll(d, 0o700)
		_ = os.WriteFile(filepath.Join(d, "Cookies"), []byte("x"), 0o600)
	}
	if err := r.run(t, "disable"); err != nil {
		t.Fatal(err)
	}
	if servers := readServers(t, r.mcp); len(servers) != 1 {
		t.Fatalf("servers %v", servers)
	}
	if _, err := os.Stat(filepath.Join(p.pwProfile, "Cookies")); err != nil || !strings.Contains(r.out.String(), p.pwProfile) {
		t.Errorf("profile should be kept and named: %v\n%s", err, r.out.String())
	}
	r.out.Reset()
	if err := r.run(t, "disable"); err != nil || !strings.Contains(r.out.String(), "nothing to remove") {
		t.Fatalf("second disable: %v %s", err, r.out.String())
	}
	if err := r.run(t, "disable", "--remove-profile"); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{p.pwProfile, p.oldProfile} {
		if _, err := os.Stat(d); err == nil {
			t.Errorf("--remove-profile left %s", d)
		}
	}
}
