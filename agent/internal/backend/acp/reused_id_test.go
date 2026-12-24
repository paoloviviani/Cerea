package acp

import "testing"

// goose numbers a new session after the newest one left, so a deleted session's
// id comes back: nothing of the old one may still be under it.
func TestADeletedSessionsIDStartsCleanWhenGivenOutAgain(t *testing.T) {
	r := newRegistry()
	old := r.getOrCreate("s1", "/w")
	r.delete("s1")
	if !old.deleted {
		t.Error("the deleted session's state is not marked")
	}
	r.getOrCreate("s1", "") // a late notification of the old session
	if !r.revive("s1") || r.revive("s1") {
		t.Fatal("revive should answer true once, for a deleted id")
	}
	if _, ok := r.get("s1"); ok {
		t.Error("the late notification's state is still there")
	}
	if _, ok := r.getOrCreateListed("s1", "/w"); !ok {
		t.Error("the new session is left out of listings")
	}
}
