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

// vibeBackendFor wires the ACP backend the way startVibeBackend does for a Vibe home,
// without starting Vibe.
func vibeBackendFor(home string) *backendacp.Backend {
	return backendacp.New(backendacp.Config{
		Models:        func() []backend.Model { return vibeConfiguredModels(home) },
		ModelProvider: vibeModelProvider(home),
	})
}

func writeVibeConfig(t *testing.T, home, config string) {
	t.Helper()
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
}

// Vibe's models (its config.toml) reach the machine's offer as gateway models when
// their provider is galopin's proxy: the ACP backend stamps policy.GatewayProviderID
// on exactly those, so the default free-model gate keeps them.
func TestVibeModelsAreOfferedAsGatewayModels(t *testing.T) {
	home := t.TempDir()
	config := `active_model = "Inkling-2-Mini"

[[models]]
name = "Inkling-2-Mini"
provider = "galopin"
alias = "Inkling-2-Mini"
max_context_length = 262144

[[models]]
name = "my/paolo-code"
provider = "galopin"
alias = "my/paolo-code"
max_context_length = 1048576

[[models]]
name = "my/paolo-cortecs-mistral-large-4-0"
provider = "galopin"
alias = "my/paolo-cortecs-mistral-large-4-0"
max_context_length = 1000000
`
	writeVibeConfig(t, home, config)
	m := &machine{engines: enginesOf(vibeBackendFor(home)), pol: policy.Default()}
	models, hidden, err := m.offeredModels(context.Background(), m.defaultBack(), "")
	if err != nil {
		t.Fatal(err)
	}
	if hidden != 0 || len(models) != 3 {
		t.Fatalf("offered %d, hidden %d; want 3 and 0: %+v", len(models), hidden, models)
	}
	for _, mod := range models {
		if mod.ProviderID != policy.GatewayProviderID {
			t.Fatalf("%s offered with provider %q", mod.ID, mod.ProviderID)
		}
	}
}

// The hole the owner found: a [[models]] entry under any provider other than galopin's
// proxy is a local model, not a gateway one. With one galopin model and one
// local-provider model in the config, the offer keeps the galopin one and hides the
// local one, and the gate refuses driving the local one while it allows the galopin one.
func TestVibeLocalProviderModelIsHiddenAndRefused(t *testing.T) {
	home := t.TempDir()
	config := `active_model = "my/paolo-code"

[[models]]
name = "my/paolo-code"
provider = "galopin"
alias = "my/paolo-code"
max_context_length = 1048576

[[models]]
name = "local-model"
provider = "ollama"
alias = "local-model"
max_context_length = 32000
`
	writeVibeConfig(t, home, config)

	// The provider stamp is per entry: galopin's proxy for the galopin one, none else.
	prov := vibeModelProvider(home)
	if got := prov("my/paolo-code"); got != policy.GatewayProviderID {
		t.Errorf("provider of the galopin model = %q, want %q", got, policy.GatewayProviderID)
	}
	if got := prov("local-model"); got != "" {
		t.Errorf("provider of the local model = %q, want none", got)
	}
	if got := prov("not-in-config"); got != "" {
		t.Errorf("provider of an unconfigured id = %q, want none", got)
	}

	// The engine's static list carries both, stamped per model...
	back := vibeBackendFor(home)
	all, err := back.Models(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(all) != 2 {
		t.Fatalf("engine list = %+v, want both configured models", all)
	}
	for _, mod := range all {
		want := ""
		if mod.ID == "my/paolo-code" {
			want = policy.GatewayProviderID
		}
		if mod.ProviderID != want {
			t.Errorf("%s stamped %q, want %q", mod.ID, mod.ProviderID, want)
		}
	}

	// ...and the machine's offer (the gate applied) keeps only the gateway one.
	m := &machine{engines: enginesOf(back), pol: policy.Default()}
	ctx := context.Background()
	models, hidden, err := m.offeredModels(ctx, m.defaultBack(), "")
	if err != nil {
		t.Fatal(err)
	}
	if hidden != 1 || len(models) != 1 || models[0].ID != "my/paolo-code" {
		t.Fatalf("offered %+v, hidden %d; want [my/paolo-code] and 1", models, hidden)
	}
	if !m.modelAllowed(ctx, m.defaultBack(), "", "my/paolo-code") {
		t.Error("modelAllowed refused the galopin-provider model")
	}
	if m.modelAllowed(ctx, m.defaultBack(), "", "local-model") {
		t.Error("modelAllowed allowed the local-provider model")
	}
}
