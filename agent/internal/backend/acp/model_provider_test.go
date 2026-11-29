package acp

import (
	"context"
	"testing"

	"galopin/internal/backend"
)

// The engine's own model list (Vibe's config.toml) and the models a session reports
// both come back stamped with the provider the engine reaches them through.
func TestModelProviderIDStampsEngineAndSessionModels(t *testing.T) {
	b := New(Config{
		Models:          func() []backend.Model { return []backend.Model{{ID: "Inkling-2-Mini", Label: "Inkling-2-Mini"}} },
		ModelProviderID: "pystino",
	})
	models, err := b.Models(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 1 || models[0].ID != "Inkling-2-Mini" || models[0].ProviderID != "pystino" {
		t.Fatalf("engine list: %+v (want Inkling-2-Mini stamped pystino)", models)
	}

	// Session-discovered models: the legacy models object and the configOptions select.
	legacy := parseSessionConfig(map[string]any{
		"models": map[string]any{
			"currentModelId":  "my/paolo-code",
			"availableModels": []any{map[string]any{"modelId": "my/paolo-code", "name": "my/paolo-code"}},
		},
	}, "pystino")
	if len(legacy.models) != 1 || legacy.models[0].ProviderID != "pystino" {
		t.Fatalf("legacy session models: %+v", legacy.models)
	}
	option := parseSessionConfig(map[string]any{
		"configOptions": []any{map[string]any{
			"id": "model", "category": "model", "currentValue": "my/cortecs",
			"options": []any{map[string]any{"value": "my/cortecs", "name": "my/cortecs"}},
		}},
	}, "pystino")
	if len(option.models) != 1 || option.models[0].ProviderID != "pystino" {
		t.Fatalf("config option models: %+v", option.models)
	}

	// No provider configured: the engine's own naming is kept (nothing is stamped).
	plain := New(Config{Models: func() []backend.Model { return []backend.Model{{ID: "free/x"}} }})
	got, _ := plain.Models(context.Background(), "")
	if len(got) != 1 || got[0].ProviderID != "" {
		t.Fatalf("unset ModelProviderID stamped a provider: %+v", got)
	}
}
