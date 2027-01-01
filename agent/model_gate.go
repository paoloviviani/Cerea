package main

import (
	"context"

	"galopin/internal/backend"
	"galopin/internal/policy"
)

// modelAllowed is the free-model gate every model id a session, a command or a delegate
// names goes through. A model is allowed when the machine allows models outside the gateway, when its id
// is a gateway id ("pystino/<model>"), or when the machine's own offer lists it as a
// gateway model: an engine that reaches its models only through galopin's proxy (Vibe's
// bare aliases, goose) has its models stamped with that provider, so the offer, not the
// id, says they are gateway models. IsGatewayModel is the one predicate both halves use.
// An id the offer does not list is refused.
func (mc *machine) modelAllowed(ctx context.Context, back backend.Backend, dir, id string) bool {
	if mc.pol.OutsideModelsAllowed() || policy.IsGatewayModel(id, "") {
		return true
	}
	offered, _, err := mc.offeredModels(ctx, back, dir)
	if err != nil {
		return false
	}
	for _, m := range offered {
		if m.ID == id && policy.IsGatewayModel(m.ID, m.ProviderID) {
			return true
		}
	}
	return false
}
