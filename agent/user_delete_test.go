package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"galopin/internal/backend"
)

// A person's delete of a session (session.delete / session.archive) must not
// cost another session the reports it is owed.

func (r *coordRig) userDelete(id string) {
	r.t.Helper()
	raw, _ := json.Marshal(map[string]string{"sessionId": id})
	if _, operr := r.mc.Handle(context.Background(), "session.delete", raw); operr != nil {
		r.t.Fatal(operr)
	}
}

func TestDeletingAFinishedDelegateKeepsItsQueuedReport(t *testing.T) {
	r := reportRig(t)
	id := r.spawn(map[string]any{})
	r.status("caller", backend.StatusBusy)
	r.finishTurn(id, "the parser is fixed")
	r.userDelete(id)
	r.status("caller", backend.StatusIdle)
	got := r.toCaller()
	if len(got) != 1 || !strings.Contains(got[0].prompt.Text, "the parser is fixed") {
		t.Fatalf("delivered = %+v, want the report", got)
	}
}

func TestDeletingARunningDelegateTellsItsSpawner(t *testing.T) {
	r := reportRig(t)
	id := r.spawn(map[string]any{})
	r.status(id, backend.StatusBusy)
	r.userDelete(id)
	got := r.toCaller()
	if len(got) != 1 || !strings.Contains(got[0].prompt.Text, "was deleted before it finished") {
		t.Fatalf("delivered = %+v, want the notice", got)
	}
}

func TestDeletingACommitteeMemberKeepsTheCommittee(t *testing.T) {
	r, _ := committeeRig(t)
	ids, _, err := r.committee(map[string]any{"title": "Q", "question": "?", "profiles": []string{"", "", ""}})
	if err != nil {
		t.Fatal(err)
	}
	r.finishTurn(ids[0], "answer of the first")
	r.userDelete(ids[0]) // finished: its answer stays
	r.status(ids[1], backend.StatusBusy)
	r.userDelete(ids[1]) // running: said to be deleted
	r.finishTurn(ids[2], "answer of the third")
	got := r.toCaller()
	if len(got) != 1 {
		t.Fatalf("delivered %d message(s), want one", len(got))
	}
	for _, want := range []string{"3 of 3", "answer of the first", "was deleted before it finished", "answer of the third"} {
		if !strings.Contains(got[0].prompt.Text, want) {
			t.Errorf("message lacks %q: %s", want, got[0].prompt.Text)
		}
	}
}

func TestCleanupForgetsEachSessionAsItIsDeleted(t *testing.T) {
	r := cleanupTree(t, nil)
	var seen []string
	r.cb.onDelete = func(id string) {
		if id == "kid" {
			r.cb.mu.Lock()
			seen = append([]string(nil), r.cb.forgotten...)
			r.cb.mu.Unlock()
		}
	}
	if _, _, err := r.cleanup("caller", "kid"); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 1 || seen[0] != "grand" {
		t.Fatalf("forgotten when kid was deleted = %v, want grand already", seen)
	}
}
