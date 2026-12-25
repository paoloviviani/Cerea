package main

import (
	"strings"
	"testing"

	"galopin/internal/backend"
)

// A command that ends during the delegate's turn starts a follow-up turn after
// it: the report waits for that one.

func endsDuringTheTurn(r *coordRig) string {
	r.t.Helper()
	child := r.spawn(map[string]any{})
	r.status(child, backend.StatusBusy)
	r.background(child, 1, 0)
	r.say(child, "assistant", "EARLIER", t0)
	r.background(child, 0, 0)
	r.status(child, backend.StatusBusy) // a repeat within the turn changes nothing
	r.status(child, backend.StatusIdle)
	return child
}

func TestACommandEndingDuringTheTurnReportsTheFollowUp(t *testing.T) {
	r, ts := committeeRig(t)
	child := endsDuringTheTurn(r)
	if got := r.toCaller(); len(got) != 0 {
		t.Fatalf("reported before the follow-up: %q", got[0].prompt.Text)
	}
	r.status(child, backend.StatusBusy)
	r.say(child, "assistant", "FINAL", t0)
	r.status(child, backend.StatusIdle)
	for _, f := range ts.fns {
		f()
	}
	got := r.toCaller()
	if len(got) != 1 || !strings.Contains(got[0].prompt.Text, "FINAL") {
		t.Fatalf("prompts to the spawner = %+v", got)
	}
}

func TestACommandEndingDuringTheTurnWithNoFollowUpReportsAfterTheWait(t *testing.T) {
	r, ts := committeeRig(t)
	endsDuringTheTurn(r)
	if len(r.toCaller()) != 0 || len(ts.fns) != 1 {
		t.Fatalf("reports = %d, waits = %d", len(r.toCaller()), len(ts.fns))
	}
	ts.fns[0]()
	got := r.toCaller()
	if len(got) != 1 || !strings.Contains(got[0].prompt.Text, "EARLIER") {
		t.Fatalf("prompts to the spawner = %+v", got)
	}
}

func TestAnArmedWaitIsNotPostponedAndCanBeArmedAgain(t *testing.T) {
	r, ts := committeeRig(t)
	child := startsWithCommand(r)
	r.background(child, 0, 0)
	for range 3 { // other sessions going idle
		r.status("peer", backend.StatusBusy)
		r.status("peer", backend.StatusIdle)
	}
	if len(ts.fns) != 1 {
		t.Fatalf("waits armed = %d, want 1", len(ts.fns))
	}
	r.background(child, 1, 0) // working again when the wait is over
	ts.fns[0]()
	if n := len(r.toCaller()); n != 0 {
		t.Fatalf("reported with a command running: %d", n)
	}
	r.background(child, 0, 0)
	if len(ts.fns) != 2 {
		t.Fatalf("waits armed = %d, want 2", len(ts.fns))
	}
	ts.fns[1]()
	if n := len(r.toCaller()); n != 1 {
		t.Fatalf("reports = %d, want 1", n)
	}
}

func TestASecondIdleDoesNotReportAHeldDelegate(t *testing.T) {
	r, ts := committeeRig(t)
	child := endsDuringTheTurn(r)
	r.status(child, backend.StatusIdle)
	if got := r.toCaller(); len(got) != 0 {
		t.Fatalf("reported on the repeated idle: %q", got[0].prompt.Text)
	}
	ts.fns[0]()
	if n := len(r.toCaller()); n != 1 {
		t.Fatalf("reports = %d, want 1", n)
	}
}
