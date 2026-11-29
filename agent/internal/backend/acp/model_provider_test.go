package acp

import (
	"context"
	"testing"

	"galopin/internal/backend"
)

// stampGateway is a ModelProvider like the engines' wire: the gateway provider id
// for the models of galopin's proxy, "" for any other.
func stampGateway(modelID string) string {
	if modelID == "my/paolo-code" {
		return "pystino"
	}
	return ""
}

// The engine's own model list (Vibe's config.toml) and the models a session reports
// both come back stamped per model: only the ones the engine reaches through galopin's
// proxy carry the gateway provider; a model of another provider is left as the engine
// names it, so the free-model gate refuses it.
func TestModelProviderStampsOnlyGatewayModels(t *testing.T) {
	b := New(Config{
		Models: func() []backend.Model {
			return []backend.Model{
				{ID: "my/paolo-code", Label: "my/paolo-code"},
				{ID: "local-model", Label: "local-model"},
			}
		},
		ModelProvider: stampGateway,
	})
	models, err := b.Models(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 2 {
		t.Fatalf("engine list: %+v", models)
	}
	if models[0].ID != "my/paolo-code" || models[0].ProviderID != "pystino" {
		t.Errorf("gateway model = %+v, want stamped pystino", models[0])
	}
	if models[1].ID != "local-model" || models[1].ProviderID != "" {
		t.Errorf("local-provider model = %+v, want no provider stamped", models[1])
	}

	// Session-discovered models: the legacy models object and the configOptions select.
	legacy := parseSessionConfig(map[string]any{
		"models": map[string]any{
			"currentModelId": "my/paolo-code",
			"availableModels": []any{
				map[string]any{"modelId": "my/paolo-code", "name": "my/paolo-code"},
				map[string]any{"modelId": "local-model", "name": "local-model"},
			},
		},
	}, stampGateway)
	if len(legacy.models) != 2 {
		t.Fatalf("legacy session models: %+v", legacy.models)
	}
	if legacy.models[0].ProviderID != "pystino" {
		t.Errorf("session model my/paolo-code = %+v, want pystino", legacy.models[0])
	}
	if legacy.models[1].ProviderID != "" {
		t.Errorf("session model local-model = %+v, want no provider stamped", legacy.models[1])
	}
	option := parseSessionConfig(map[string]any{
		"configOptions": []any{map[string]any{
			"id": "model", "category": "model", "currentValue": "my/paolo-code",
			"options": []any{
				map[string]any{"value": "my/paolo-code", "name": "my/paolo-code"},
				map[string]any{"value": "local-model", "name": "local-model"},
			},
		}},
	}, stampGateway)
	if len(option.models) != 2 || option.models[0].ProviderID != "pystino" || option.models[1].ProviderID != "" {
		t.Fatalf("config option models: %+v", option.models)
	}

	// No provider configured: the engine's own naming is kept (nothing is stamped).
	plain := New(Config{Models: func() []backend.Model { return []backend.Model{{ID: "free/x"}} }})
	got, _ := plain.Models(context.Background(), "")
	if len(got) != 1 || got[0].ProviderID != "" {
		t.Fatalf("nil ModelProvider stamped a provider: %+v", got)
	}
	if c := parseSessionConfig(map[string]any{
		"models": map[string]any{"availableModels": []any{map[string]any{"modelId": "free/x"}}},
	}, nil); len(c.models) != 1 || c.models[0].ProviderID != "" {
		t.Fatalf("nil ModelProvider stamped a session model: %+v", c.models)
	}
}
