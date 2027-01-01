package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"galopin/internal/permrules"
	"galopin/internal/policy"
)

// An engine wired by variables has no home of galopin's: its Plan sessions are kept in the
// state directory, so they are still on Plan after a restart.
func TestAnEnvWiredEngineKeepsPlanAcrossARestart(t *testing.T) {
	// No env-wired engine is offered today (claude has no verified release), so one is made here.
	m := &engineManifest{ID: "envy", DisplayName: "Envy",
		Binary: engineBinary{InstallDir: "x", Path: "x", OverrideEnv: "GALOPIN_ENVY_BIN"},
		Wiring: engineWiring{Type: wiringEnv, Env: map[string]string{"URL": "{proxy_url}"}},
		Modes:  engineModes{Safe: "default"}}
	engineManifests[m.ID] = m
	t.Cleanup(func() { delete(engineManifests, m.ID) })
	script := filepath.Join(t.TempDir(), "agent")
	answer := `#!/bin/sh
read -r line
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
cat >/dev/null
`
	if err := os.WriteFile(script, []byte(answer), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv(m.Binary.OverrideEnv, script)
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := saveCredentials(creds, &credentials{ShimPort: 4242, ShimSecret: "tok", RefreshToken: "r", TokenEndpoint: "http://127.0.0.1:1"}); err != nil {
		t.Fatal(err)
	}
	start := func() runningBackend {
		b, err := startEngineBackend(context.Background(), m, nil, creds, policy.Default(), nil, t.Logf)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = b.Stop() })
		return b
	}
	type words interface {
		SetPermissionMode(context.Context, string, string, permrules.Action) error
		PermissionMode(string) permrules.Action
	}
	if err := start().(words).SetPermissionMode(context.Background(), "/w", "s", permrules.Deny); err != nil {
		t.Fatal(err)
	}
	if got := start().(words).PermissionMode("s"); got != permrules.Deny {
		t.Errorf("after a restart: %s", got)
	}
}
