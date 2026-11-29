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

// Vibe's models (its config.toml) reach the machine's offer as gateway models: the ACP
// backend stamps policy.GatewayProviderID, so the default free-model gate keeps them.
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
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	// The same wiring startVibeBackend gives the ACP backend, without starting Vibe.
	back := backendacp.New(backendacp.Config{
		Models:          func() []backend.Model { return vibeConfiguredModels(home) },
		ModelProviderID: policy.GatewayProviderID,
	})
	m := &machine{back: back, pol: policy.Default()}
	models, hidden, err := m.offeredModels(context.Background(), "")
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
