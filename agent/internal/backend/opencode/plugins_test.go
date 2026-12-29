package opencode

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

func TestNormalizePlugins(t *testing.T) {
	got, err := backend.NormalizePlugins([]string{" opencode-helicone-session ", "", "@acme/plugin@1.2.3", "opencode-helicone-session"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := []string{"opencode-helicone-session", "@acme/plugin@1.2.3"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for _, bad := range []string{"--flag", "-v", "bad name", "bad\tname", strings.Repeat("a", backend.MaxPluginNameLen+1)} {
		if _, err := backend.NormalizePlugins([]string{bad}); err == nil {
			t.Errorf("accepted invalid plugin %q", bad)
		}
	}
	tooMany := make([]string, backend.MaxSessionPlugins+1)
	for i := range tooMany {
		tooMany[i] = "pkg-" + string(rune('a'+i))
	}
	if _, err := backend.NormalizePlugins(tooMany); err == nil {
		t.Error("accepted more than MaxSessionPlugins")
	}
}

func TestCreateSessionInstallsPluginsOnceAndAbortsOnFailure(t *testing.T) {
	var created int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/api/session" {
			created++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{"id": "ses_1", "directory": "/w"},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	host, portStr, err := net.SplitHostPort(u.Host)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatal(err)
	}
	b := New(Config{Bin: "opencode", Hostname: host, Port: port, Password: "x"})
	var installed []string
	var failPkg string
	b.pluginInstaller = func(_ context.Context, pkg string) error {
		installed = append(installed, pkg)
		if pkg == failPkg {
			return errors.New("registry 404")
		}
		return nil
	}

	// First create installs both plugins.
	if _, err := b.CreateSession(context.Background(), "/w", backend.CreateSessionOptions{
		Plugins: []string{"pkg-a", "pkg-b", "pkg-a"},
	}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if !reflect.DeepEqual(installed, []string{"pkg-a", "pkg-b"}) {
		t.Fatalf("installed = %v, want [pkg-a pkg-b]", installed)
	}
	if created != 1 {
		t.Fatalf("created = %d, want 1", created)
	}

	// Second create with the same plugin does not re-run installer.
	if _, err := b.CreateSession(context.Background(), "/w", backend.CreateSessionOptions{
		Plugins: []string{"pkg-a"},
	}); err != nil {
		t.Fatalf("second CreateSession: %v", err)
	}
	if len(installed) != 2 {
		t.Fatalf("re-installed cached plugin: %v", installed)
	}

	// A failing install returns an error and does not create an empty session.
	failPkg = "pkg-bad"
	if _, err := b.CreateSession(context.Background(), "/w", backend.CreateSessionOptions{
		Plugins: []string{"pkg-bad"},
	}); err == nil || !strings.Contains(err.Error(), "pkg-bad") {
		t.Fatalf("expected failure naming pkg-bad, got %v", err)
	}
	if created != 2 {
		t.Fatalf("created = %d, want 2 (failed plugin must not create session)", created)
	}
}

func TestChildEnvKeepsConfigPluginsWhenProjectConfigOff(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "opencode.json")
	if err := os.WriteFile(cfgPath, []byte(`{"plugins":["opencode-helicone-session"]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	layers := func() permrules.Layers { return permrules.Layers{} }
	got := pluginsOf(t, Config{
		Env:           []string{"PATH=/bin"},
		ConfigPath:    cfgPath,
		StateDir:      dir,
		ProjectConfig: false,
		Permissions:   layers,
	})
	floorDir := filepath.Join(dir, "opencode-floor")
	want := []string{"opencode-helicone-session", floorDir}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("plugins = %v, want %v", got, want)
	}
}
