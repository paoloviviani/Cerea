package acp

import (
	"context"
	"errors"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// On the user's own setup Plan is refused, and their modes restrict nothing.
func TestNoPlanWhereItCannotBeGuaranteed(t *testing.T) {
	b := New(Config{Command: []string{"x"}, NoPlan: true, FreeModes: []string{"approve", "auto"}})
	if err := b.SetPermissionMode(context.Background(), "", "s", permrules.Deny); !errors.Is(err, backend.ErrNoPlan) {
		t.Errorf("deny = %v", err)
	}
	if err := b.SetPermissionMode(context.Background(), "", "s", permrules.Ask); err != nil {
		t.Errorf("ask = %v", err)
	}
	if !b.Capabilities().NoPlan {
		t.Error("the capability does not say so")
	}
	if b.Restricts("auto") || b.Restricts("approve") || b.Restricts("") || !b.Restricts("chat") {
		t.Error("restricting modes")
	}
}
