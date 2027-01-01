package main

import (
	"context"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/policy"
)

// offerBack answers only the machine's offer (Models); everything else is unused here.
type offerBack struct {
	backend.Backend
	models []backend.Model
}

func (o offerBack) Models(context.Context, string) ([]backend.Model, error) { return o.models, nil }

func TestModelAllowedGatewayIdsAndOffer(t *testing.T) {
	offer := offerBack{models: []backend.Model{
		{ID: "Inkling-2-Mini", ProviderID: policy.GatewayProviderID},
		{ID: "my/paolo-code", ProviderID: policy.GatewayProviderID},
		{ID: "free/x", ProviderID: "opencode"},
	}}
	mc := &machine{engines: enginesOf(offer), pol: policy.Default()}
	ctx := context.Background()
	cases := []struct {
		id   string
		want bool
		why  string
	}{
		{"Inkling-2-Mini", true, "a Vibe alias the offer lists under pystino"},
		{"my/paolo-code", true, "a Vibe alias with a slash"},
		{"pystino/coder", true, "the gateway id prefix, offered or not"},
		{"free/x", false, "a free model the offer lists under another provider"},
		{"opencode/free", false, "a free id the offer does not list"},
		{"unoffered-alias", false, "a bare id the machine did not offer"},
	}
	for _, c := range cases {
		if got := mc.modelAllowed(ctx, mc.defaultBack(), "", c.id); got != c.want {
			t.Errorf("modelAllowed(%q) = %v, want %v (%s)", c.id, got, c.want, c.why)
		}
	}

	open := &machine{engines: enginesOf(offer), pol: policy.Policy{AllowFreeModels: true}}
	if !open.modelAllowed(ctx, open.defaultBack(), "", "free/x") {
		t.Error("a machine that allows free models refused a free model")
	}
}

// TestGatewayModelDriveGateAndOfferAgree pins one table against both halves of
// the same question: policy.IsGatewayModel, whether the offer keeps the model,
// and whether the drive gate lets it through. A bare alias is a gateway model
// only when the offer stamps the provider on it.
func TestGatewayModelDriveGateAndOfferAgree(t *testing.T) {
	cases := []struct {
		name     string
		id       string
		provider string
		want     bool
	}{
		{"gateway prefix", "pystino/coder", "", true},
		{"gateway provider", "alias", policy.GatewayProviderID, true},
		{"bare alias with provider", "Inkling-2-Mini", policy.GatewayProviderID, true},
		{"bare alias without provider", "Inkling-2-Mini", "", false},
		{"free model", "free/x", "opencode", false},
		{"literal pystino as its own provider", "pystino", policy.GatewayProviderID, true},
		{"literal pystino with no provider", "pystino", "", false},
		{"pystino/ alone", "pystino/", "", true},
	}
	ctx := context.Background()
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := policy.IsGatewayModel(c.id, c.provider); got != c.want {
				t.Errorf("IsGatewayModel(%q, %q) = %v, want %v", c.id, c.provider, got, c.want)
			}
			mc := &machine{engines: enginesOf(offerBack{models: []backend.Model{{ID: c.id, ProviderID: c.provider}}}), pol: policy.Default()}
			models, hidden, err := mc.offeredModels(ctx, mc.defaultBack(), "")
			if err != nil {
				t.Fatal(err)
			}
			offered := len(models) == 1 && models[0].ID == c.id
			if offered != c.want {
				t.Errorf("offeredModels kept %q = %v, want %v (hidden %d)", c.id, offered, c.want, hidden)
			}
			if got := mc.modelAllowed(ctx, mc.defaultBack(), "", c.id); got != c.want {
				t.Errorf("modelAllowed(%q) = %v, want %v", c.id, got, c.want)
			}
		})
	}
}
