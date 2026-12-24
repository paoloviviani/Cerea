package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const connectEntry = `{"command": "/opt/cerea/galopin", "args": ["browser", "mcp-launch", "--connect-file", "/a/cdp-endpoint", "--state-dir", "/s"]}`

const standaloneEntry = `{"command": "node", "args": ["/s/browser/playwright-mcp/cli.js", "--user-data-dir", "/s/browser/playwright-profile"]}`

// installed lays out what an older galopin's browser leaves in its state directory.
func installed(t *testing.T, state, info string) browserPaths {
	t.Helper()
	p := pathsFor(state)
	for _, d := range []string{p.browsers, p.pwDir, p.pwOut, p.pwProfile, p.oldRuntime, p.oldProfile} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "f"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for path, body := range map[string]string{p.pwInfo: info, p.oldKey: "k", p.oldInfo: "{}"} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return p
}

func retire(mcp, state string) []string {
	var lines []string
	retireStandaloneBrowser(mcp, state, func(f string, a ...any) { lines = append(lines, fmt.Sprintf(f, a...)) })
	return lines
}

func there(path string) bool { _, err := os.Stat(path); return err == nil }

func writeMode(t *testing.T, path, body string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestRetireRemovesOnlyTheStandaloneBrowserAndKeepsTheSignIns(t *testing.T) {
	for _, tc := range []struct{ name, entry, key string }{
		{"playwright with its own profile", standaloneEntry, playwrightConnectorName},
		{"disabled", `{"command": "node", "disabled": true}`, playwrightConnectorName},
		{"not an object", `null`, playwrightConnectorName},
		{"the retired runtime", `{"command": "node", "args": ["cerea-browser.mjs"]}`, legacyBrowserConnectorName},
		{"the retired runtime in the app", `{"command": "node", "args": ["cerea-browser.mjs", "--connect-file", "/a"]}`, legacyBrowserConnectorName},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state := t.TempDir()
			p := installed(t, state, `{"node":"node"}`)
			mcp := filepath.Join(state, "mcp.json")
			before := "{\n  \"keep\": [1, 2],\n  \"mcpServers\": {\n    \"notes\": {\"command\":   \"x\"},\n    \"" + tc.key + "\": " + tc.entry + "\n  }\n}\n"
			writeMode(t, mcp, before, 0o640)
			lines := retire(mcp, state)
			want := "{\n  \"keep\": [1, 2],\n  \"mcpServers\": {\n    \"notes\": {\"command\":   \"x\"}\n  }\n}\n"
			if got := readFile(t, mcp); got != want {
				t.Errorf("mcp.json:\n%q", got)
			}
			if st, _ := os.Stat(mcp); st.Mode().Perm() != 0o640 {
				t.Errorf("mode %v", st.Mode())
			}
			for _, gone := range []string{p.browsers, p.pwDir, p.pwInfo, p.oldRuntime, p.oldKey, p.oldInfo} {
				if there(gone) {
					t.Errorf("%s is still there", gone)
				}
			}
			for _, kept := range []string{filepath.Join(p.pwProfile, "f"), filepath.Join(p.oldProfile, "f"), p.pwOut} {
				if !there(kept) {
					t.Errorf("%s was deleted", kept)
				}
			}
			if len(lines) != 1 || !strings.Contains(lines[0], p.pwProfile) || !strings.Contains(lines[0], p.oldProfile) ||
				!strings.Contains(lines[0], "galopin browser disable --remove-profile") || !strings.Contains(lines[0], "browser extension") {
				t.Errorf("log: %q", lines)
			}
			if again := retire(mcp, state); len(again) != 0 {
				t.Errorf("said it again: %q", again)
			}
		})
	}
}

func TestRetireLeavesTheDesktopAppsEntryAsItIs(t *testing.T) {
	state := t.TempDir()
	p := installed(t, state, `{"node":"node","connectFile":"/a/cdp-endpoint"}`)
	mcp := filepath.Join(state, "mcp.json")
	body := `{"mcpServers": {"cerea-playwright": ` + connectEntry + `, "notes": {"command": "x"}}}`
	writeMode(t, mcp, body, 0o600)
	if lines := retire(mcp, state); len(lines) != 0 || readFile(t, mcp) != body {
		t.Errorf("touched: %q", lines)
	}
	for _, kept := range []string{p.browsers, p.pwDir, p.pwInfo, p.oldRuntime} {
		if !there(kept) {
			t.Errorf("%s was deleted", kept)
		}
	}
}

func TestRetireKeepsPlaywrightMCPWhileTheAppUsesIt(t *testing.T) {
	for name, tc := range map[string]struct{ info, servers string }{
		"the app's entry beside the retired one": {`{}`, `"cerea-playwright": ` + connectEntry + `, "cerea-browser": {"command": "n"}`},
		"set up for the app, an old entry":       {`{"connectFile":"/a/cdp-endpoint"}`, `"cerea-playwright": ` + standaloneEntry},
	} {
		t.Run(name, func(t *testing.T) {
			state := t.TempDir()
			p := installed(t, state, tc.info)
			mcp := filepath.Join(state, "mcp.json")
			writeMode(t, mcp, `{"mcpServers": {`+tc.servers+`}}`, 0o600)
			retire(mcp, state)
			if !there(p.pwDir) || !there(p.pwInfo) || there(p.browsers) || there(p.oldRuntime) {
				t.Error("the wrong software was removed")
			}
		})
	}
}

func TestRetireChangesNothingItCannotReadOrMayNotWrite(t *testing.T) {
	standalone := `{"mcpServers": {"cerea-playwright": ` + standaloneEntry + `}}`
	for name, tc := range map[string]struct {
		body string
		mode os.FileMode
		says bool
	}{
		"read-only":     {standalone, 0o400, true},
		"not JSON":      {`{"mcpServers": { // mine`, 0o600, false},
		"no entries":    {`{"mcpServers": {"notes": {"command": "x"}}}`, 0o600, false},
		"empty":         {``, 0o600, false},
		"missing":       {"-", 0o600, false},
		"not an object": {`{"mcpServers": []}`, 0o600, false},
	} {
		t.Run(name, func(t *testing.T) {
			state := t.TempDir()
			p := installed(t, state, `{}`)
			mcp := filepath.Join(state, "mcp.json")
			if tc.body != "-" {
				writeMode(t, mcp, tc.body, tc.mode)
			}
			lines := retire(mcp, state)
			if tc.body == "-" {
				if there(mcp) {
					t.Error("the file was created")
				}
			} else if readFile(t, mcp) != tc.body {
				t.Error("the file was changed")
			}
			if !there(p.browsers) || !there(p.pwDir) {
				t.Error("software was removed")
			}
			if (len(lines) == 1) != tc.says {
				t.Errorf("log: %q", lines)
			}
		})
	}
}

// The hub galopin run serves: a custom --mcp-config, here through a symlink, is cleaned at start and
// again at a reload, and a standalone browser is never listed, also where the file cannot be changed.
func TestConnectorsNeverOfferAStandaloneBrowser(t *testing.T) {
	state := t.TempDir()
	custom := t.TempDir()
	real := filepath.Join(custom, "real.json")
	link := filepath.Join(custom, "mine.json")
	body := `{"mcpServers": {"cerea-playwright": ` + standaloneEntry + `, "notes": {"command": "x"}}}`
	writeMode(t, real, body, 0o600)
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	mc := &machine{}
	hub := mc.startConnectors(state, link)
	names := func() []string {
		var out []string
		for _, s := range hub.List() {
			out = append(out, s.Name)
		}
		return out
	}
	if got := names(); len(got) != 1 || got[0] != "notes" {
		t.Errorf("listed %v", got)
	}
	if st, err := os.Lstat(link); err != nil || st.Mode()&os.ModeSymlink == 0 || strings.Contains(readFile(t, real), "cerea-") {
		t.Errorf("the linked file: %v %s", err, readFile(t, real))
	}
	writeMode(t, real, body, 0o600)
	hub.Reload()
	if got := names(); len(got) != 1 || strings.Contains(readFile(t, real), "cerea-") {
		t.Errorf("after a reload: %v", got)
	}
	if err := os.Chmod(real, 0o600); err != nil {
		t.Fatal(err)
	}
	writeMode(t, real, body, 0o600)
	if err := os.Chmod(real, 0o400); err != nil {
		t.Fatal(err)
	}
	hub.Reload()
	if got := names(); len(got) != 1 || got[0] != "notes" || readFile(t, real) != body {
		t.Errorf("read-only: listed %v, %s", got, readFile(t, real))
	}
}
