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
	mc := &machine{back: offer, pol: policy.Default()}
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
		if got := mc.modelAllowed(ctx, "", c.id); got != c.want {
			t.Errorf("modelAllowed(%q) = %v, want %v (%s)", c.id, got, c.want, c.why)
		}
	}

	open := &machine{back: offer, pol: policy.Policy{AllowFreeModels: true}}
	if !open.modelAllowed(ctx, "", "free/x") {
		t.Error("a machine that allows free models refused a free model")
	}
}
