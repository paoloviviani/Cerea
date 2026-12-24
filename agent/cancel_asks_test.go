package main

import (
	"encoding/json"
	"testing"

	"galopin/internal/permrules"
)

// Stop ends the turn an ask belongs to, and an engine may not announce that the ask went with it:
// left in the list, the session says it needs the user for good.
func TestCancelClosesTheAsksOfTheStoppedTurn(t *testing.T) {
	mc, _, _ := denyMachine(t, permrules.Ask)
	askFor(mc, "per_1", "bash")
	if n := mc.mat.PendingPermissions("s1"); n != 1 {
		t.Fatalf("pending before Stop = %d, want 1", n)
	}
	args, _ := json.Marshal(map[string]string{"sessionId": "s1"})
	if _, operr := mc.opSessionCancel(t.Context(), args); operr != nil {
		t.Fatalf("cancel: %v", operr)
	}
	if n := mc.mat.PendingPermissions("s1"); n != 0 {
		t.Errorf("pending after Stop = %d, want 0", n)
	}
	// The next turn's asks are taken as before.
	askFor(mc, "per_2", "bash")
	if n := mc.mat.PendingPermissions("s1"); n != 1 {
		t.Errorf("pending in the next turn = %d, want 1", n)
	}
}
