package main

import (
	"context"

	"galopin/internal/policy"
)

// modelAllowed is the free-model gate every model id a session, a command or a delegate
// names goes through. A model is allowed when the machine allows free models, when its id
// is a gateway id ("pystino/<model>"), or when the machine's own offer lists it under the
// gateway provider: an engine that reaches its models only through galopin's proxy (Vibe's
// bare aliases, goose) has its models stamped with that provider, so the offer, not the id,
// says they are gateway models. An id the offer does not list is refused.
func (mc *machine) modelAllowed(ctx context.Context, dir, id string) bool {
	if mc.pol.AllowFreeModels || len(mc.pol.FilterModelIDs([]string{id})) > 0 {
		return true
	}
	offered, _, err := mc.offeredModels(ctx, dir)
	if err != nil {
		return false
	}
	for _, m := range offered {
		if m.ID == id && m.ProviderID == policy.GatewayProviderID {
			return true
		}
	}
	return false
}
