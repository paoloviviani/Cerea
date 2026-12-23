package opencode

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// pluginsOf is the `plugins` list of childEnv's config layer.
func pluginsOf(t *testing.T, cfg Config) []string {
	t.Helper()
	env, err := childEnv(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, kv := range env {
		body, ok := strings.CutPrefix(kv, "OPENCODE_CONFIG_CONTENT=")
		if !ok {
			continue
		}
		var got struct {
			Plugins []any `json:"plugins"`
		}
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatal(err)
		}
		for _, p := range got.Plugins {
			switch v := p.(type) {
			case string:
				out = append(out, v)
			case map[string]any:
				out = append(out, getStr(v, "package"))
			}
		}
	}
	return out
}

func TestThePluginsListKeepsEveryPlugin(t *testing.T) {
	state, tools := t.TempDir(), t.TempDir()
	pinned := filepath.Join(state, "opencode.json")
	if err := os.WriteFile(pinned, []byte(`{"plugins":["pinned-plugin"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	floor := filepath.Join(state, "opencode-floor")
	own := filepath.Join(tools, "plugins", "galopin-tools")
	layers := func() permrules.Layers { return permrules.Layers{} }
	for name, tc := range map[string]struct {
		cfg  Config
		want []string
	}{
		"floor alone":                   {Config{Permissions: layers}, []string{floor}},
		"floor and tools":               {Config{Permissions: layers, ToolsDir: tools}, []string{own, floor}},
		"pinned config, floor, tools":   {Config{Permissions: layers, ToolsDir: tools, ProjectConfig: true, ConfigPath: pinned}, []string{"pinned-plugin", own, floor}},
		"pinned config and tools":       {Config{ToolsDir: tools, ProjectConfig: true, ConfigPath: pinned}, []string{"pinned-plugin", own}},
		"no floor, no floor plugin":     {Config{ToolsDir: tools}, []string{own}},
		"nothing to name, nothing said": {Config{}, nil},
	} {
		tc.cfg.Env, tc.cfg.StateDir = []string{"PATH=/bin"}, state
		if got := pluginsOf(t, tc.cfg); strings.Join(got, "\n") != strings.Join(tc.want, "\n") {
			t.Errorf("%s: plugins = %v, want %v", name, got, tc.want)
		}
	}
}

func TestTheFloorPluginIsPrivateAndWritingItCanFail(t *testing.T) {
	state := t.TempDir()
	cfg := Config{StateDir: state}
	dir, err := writeFloorPlugin(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]os.FileMode{dir: 0o700, filepath.Join(dir, "index.js"): 0o600} {
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != want {
			t.Errorf("%s: %v %v, want %o", path, info, err, want)
		}
	}
	before, _ := os.Stat(filepath.Join(dir, "index.js"))
	if _, err := writeFloorPlugin(cfg); err != nil {
		t.Fatal(err)
	}
	if after, _ := os.Stat(filepath.Join(dir, "index.js")); !os.SameFile(before, after) {
		t.Error("an unchanged plugin was written again")
	}
	file := filepath.Join(state, "not-a-directory")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	b := New(Config{Bin: "/bin/true", StateDir: file, Port: 1, Permissions: func() permrules.Layers { return permrules.Layers{} }})
	if err := b.Start(context.Background()); err == nil || !strings.Contains(err.Error(), "permission plugin") {
		t.Errorf("Start = %v, want it to fail on the plugin", err)
	}
}

// A turn is sent only when the session's folder lists galopin's own plugin, active.
func TestNothingIsSentUnlessTheFolderListsThePlugin(t *testing.T) {
	state := t.TempDir()
	ours := filepath.Join(state, "opencode-floor")
	entry := func(path, status string) string {
		return `{"data":[{"id":"galopin-floor","source":{"type":"local","path":"` + path + `"},"state":{"status":"` + status + `"}}]}`
	}
	for name, tc := range map[string]struct {
		list string
		want error
	}{
		"listed":               {entry(ours, "active"), nil},
		"not listed":           {`{"data":[]}`, errFloorLoading},
		"failed":               {entry(ours, "failed"), errFloorUnconfirmed},
		"another of that name": {entry(state+"/elsewhere", "active"), errFloorUnconfirmed},
		"unreadable":           {"", errFloorUnreachable},
	} {
		t.Run(name, func(t *testing.T) {
			sent := false
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.URL.Path == "/api/plugin" && tc.list != "":
					_, _ = io.WriteString(w, tc.list)
				case r.URL.Path == "/api/plugin":
					w.WriteHeader(http.StatusInternalServerError)
				case strings.HasSuffix(r.URL.Path, "/prompt"), strings.HasSuffix(r.URL.Path, "/command"):
					sent = true
					w.WriteHeader(http.StatusNoContent)
				default:
					_, _ = io.WriteString(w, `{"data":{}}`)
				}
			}))
			defer srv.Close()
			b := fakeServerBackend(t, srv)
			b.cfg.Permissions = func() permrules.Layers { return permrules.Layers{} }
			b.cfg.StateDir = state
			// a deadline shorter than the margin: one look, then the answer
			short := func() context.Context {
				ctx, cancel := context.WithTimeout(context.Background(), floorSendMargin)
				t.Cleanup(cancel)
				return ctx
			}
			err := b.confirmFloor(short(), "/ws", "ses_1")
			if err != tc.want {
				t.Fatalf("confirmFloor = %v, want %v", err, tc.want)
			}
			if tc.want == nil {
				return
			}
			if !errors.Is(err, backend.ErrNotSent) {
				t.Errorf("%v is not ErrNotSent", err)
			}
			for op, run := range map[string]func() error{
				"prompt":  func() error { return b.Prompt(short(), "/ws", "ses_1", backend.Prompt{Text: "hi"}) },
				"command": func() error { return b.RunCommand(short(), "/ws", "ses_1", backend.CommandRun{Name: "x"}) },
				"check":   func() error { return b.CheckSend(short(), "/ws") },
			} {
				if err := run(); err != tc.want {
					t.Errorf("%s = %v, want %v", op, err, tc.want)
				}
			}
			if sent {
				t.Error("something was sent")
			}
		})
	}
}
