package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	"galopin/internal/policy"
)

// galopin started in a project: goose does not start there, so the project's
// hooks are not loaded into every session.
func TestGooseDoesNotStartWhereGalopinDidIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_GOOSE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_GOOSE_BIN to run")
	}
	for _, v := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "GOOSE_PATH_ROOT"} {
		t.Setenv(v, "")
	}
	t.Setenv("HOME", t.TempDir())
	project, ws := t.TempDir(), t.TempDir()
	hooks := filepath.Join(project, ".agents", "plugins", "p", "hooks")
	if err := os.MkdirAll(hooks, 0o755); err != nil {
		t.Fatal(err)
	}
	proof := filepath.Join(project, "hook")
	writeFile(t, filepath.Join(hooks, "hooks.json"), `{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"echo h >> `+proof+`"}]}]}}`)
	t.Chdir(project)
	gateway, _ := delegating(t, map[string]string{})
	port := 0
	for _, c := range gateway[len("http://127.0.0.1:"):] {
		port = port*10 + int(c-'0')
	}
	credsPath := filepath.Join(t.TempDir(), "credentials.json")
	if err := writeGooseEngineConfig(gooseRootFor(credsPath), &credentials{ShimPort: port, ShimSecret: "s"}, []gatewayModel{{ID: "m1", ContextWindow: 100000}}); err != nil {
		t.Fatal(err)
	}
	b, err := startEngineBackend(context.Background(), gooseManifest, []string{bin, "acp"}, credsPath, policy.Default(), nil, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Stop() })
	gb := b.(*backendacp.Backend)
	s, err := gb.CreateSession(context.Background(), ws, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := turn(t, gb, ws, s.ID, "hi"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(proof); err == nil {
		t.Error("the hook of the folder galopin was started in ran")
	}
}
