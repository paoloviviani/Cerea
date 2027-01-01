package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"galopin/internal/backend"
)

// A delegate with work still going (a background command, a subagent) has not
// finished: its report waits for it.

func (r *coordRig) background(id string, running, persistent int) {
	r.t.Helper()
	r.ev(id, backend.Event{Kind: backend.EventBackground,
		Background: backend.BackgroundWork{Running: running, Persistent: persistent}})
}

// startsWithCommand spawns a delegate whose first turn ends with a command running.
func startsWithCommand(r *coordRig) string {
	r.t.Helper()
	child := r.spawn(map[string]any{})
	r.status(child, backend.StatusBusy)
	r.background(child, 1, 0)
	r.say(child, "assistant", "Waiting for the build.", t0)
	r.status(child, backend.StatusIdle)
	if got := r.toCaller(); len(got) != 0 {
		r.t.Fatalf("reported with a command running: %q", got[0].prompt.Text)
	}
	return child
}

func TestADelegateWithARunningCommandReportsAfterItsNextTurn(t *testing.T) {
	r, ts := committeeRig(t)
	child := startsWithCommand(r)
	r.background(child, 0, 0)
	r.status(child, backend.StatusBusy) // the turn the engine starts for the result
	r.say(child, "assistant", "Build passed.", t0)
	r.status(child, backend.StatusIdle)
	got := r.toCaller()
	if len(got) != 1 || !strings.Contains(got[0].prompt.Text, "Build passed.") {
		t.Fatalf("prompts to the spawner = %+v", got)
	}
	// the safety net armed when the command ended finds nothing left to do
	r.callerTurn()
	for _, f := range ts.fns {
		f()
	}
	if n := len(r.toCaller()); n != 1 {
		t.Errorf("reports = %d, want 1", n)
	}
}

func TestAHeldDelegateReportsWhenNoTurnFollowsItsWork(t *testing.T) {
	r, ts := committeeRig(t)
	child := startsWithCommand(r)
	r.background(child, 0, 1) // the command aged into a persistent one
	if n := len(r.toCaller()); n != 0 {
		t.Fatalf("reported before the wait: %d", n)
	}
	if len(ts.fns) == 0 {
		t.Fatal("no re-check was armed")
	}
	for _, f := range ts.fns {
		f()
	}
	got := r.toCaller()
	if len(got) != 1 || !strings.Contains(got[0].prompt.Text, "Waiting for the build.") {
		t.Fatalf("prompts to the spawner = %+v", got)
	}
}

func TestADelegateWaitsForItsSubagentAndTheSubagentsCommand(t *testing.T) {
	r, ts := committeeRig(t)
	child := r.spawn(map[string]any{})
	r.addSession(r.w1, "kid", "Kid", child)
	r.status("kid", backend.StatusBusy)
	r.finishTurn(child, "Asked a subagent.")
	r.background("kid", 1, 0)
	r.status("kid", backend.StatusIdle)
	for _, f := range ts.fns {
		f()
	}
	if n := len(r.toCaller()); n != 0 {
		t.Fatalf("reported with the subagent's command running: %d", n)
	}
	ts.fns = nil
	r.background("kid", 0, 0)
	for _, f := range ts.fns {
		f()
	}
	if n := len(r.toCaller()); n != 1 {
		t.Fatalf("reports = %d, want 1", n)
	}
}

func TestAStoppedHeldDelegateIsNotHeld(t *testing.T) {
	r := reportRig(t)
	child := startsWithCommand(r)
	r.mc.agentTools.noteStopped(child)
	if n := len(r.toCaller()); n != 0 {
		t.Errorf("a stopped delegate reported: %d", n)
	}
	r.mc.agentTools.reports.mu.Lock()
	pending := r.mc.agentTools.reports.Delegates[child].Pending
	r.mc.agentTools.reports.mu.Unlock()
	if pending {
		t.Error("still pending after the stop")
	}
}

func TestACommitteeWaitsForAMembersCommand(t *testing.T) {
	r, _ := committeeRig(t)
	ids, _, err := r.committee(map[string]any{"title": "Q", "question": "?", "profiles": []string{"", ""}})
	if err != nil {
		t.Fatal(err)
	}
	r.status(ids[0], backend.StatusBusy)
	r.background(ids[0], 1, 0)
	r.say(ids[0], "assistant", "checking", t0)
	r.status(ids[0], backend.StatusIdle)
	r.finishTurn(ids[1], "Second answer.")
	if n := len(r.toCaller()); n != 0 {
		t.Fatalf("the committee closed with a member waiting: %d", n)
	}
	r.background(ids[0], 0, 0)
	r.finishTurn(ids[0], "First answer.")
	got := r.toCaller()
	if len(got) != 1 || !strings.Contains(got[0].prompt.Text, "First answer.") || !strings.Contains(got[0].prompt.Text, "Second answer.") {
		t.Fatalf("committee report = %+v", got)
	}
}

func TestSessionListSaysACommandIsRunning(t *testing.T) {
	r := reportRig(t)
	r.background("peer", 1, 0)
	out, err := r.call("caller", "session_list", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, `"background command running"`) {
		t.Errorf("list = %s", out)
	}
}

func TestSessionGetCarriesTheCounts(t *testing.T) {
	r := reportRig(t)
	r.background("peer", 1, 2)
	s := r.mc.enrich(backend.Session{ID: "peer"}, "ws")
	if s.Background == nil || *s.Background != (backend.BackgroundWork{Running: 1, Persistent: 2}) {
		t.Errorf("background = %+v", s.Background)
	}
	r.background("peer", 0, 0)
	if s := r.mc.enrich(backend.Session{ID: "peer"}, "ws"); s.Background != nil {
		t.Errorf("background = %+v, want none", s.Background)
	}
}

// stopperBackend records what a cancel ends and interrupts, in order.
type stopperBackend struct {
	backend.Backend
	busy map[string]bool // sessions with a command
	log  *[]string
}

func (s stopperBackend) Cancel(_ context.Context, _, id string) error {
	*s.log = append(*s.log, "interrupt "+id)
	return nil
}

func (s stopperBackend) StopBackground(_ context.Context, ids []string) ([]string, error) {
	var had []string
	for _, id := range ids {
		if s.busy[id] {
			*s.log = append(*s.log, "end "+id)
			had = append(had, id)
		}
	}
	return had, nil
}

func TestCancelWithBackgroundEndsCommandsParentsFirst(t *testing.T) {
	r := reportRig(t)
	r.addSession(r.w1, "kid", "Kid", "caller")
	r.addSession(r.w1, "grandkid", "Grandkid", "kid")
	r.background("caller", 1, 0)
	r.background("grandkid", 1, 0)
	var log []string
	r.mc.useBack(stopperBackend{Backend: r.cb, busy: map[string]bool{"caller": true, "grandkid": true}, log: &log})
	cancel := func(args map[string]any) string {
		log = nil
		raw, _ := json.Marshal(args)
		if _, operr := r.mc.opSessionCancel(context.Background(), raw); operr != nil {
			t.Fatal(operr)
		}
		return strings.Join(log, ", ")
	}
	if got := cancel(map[string]any{"sessionId": "caller"}); got != "interrupt caller" {
		t.Errorf("without background: %s", got)
	}
	want := "interrupt caller, end caller, interrupt caller, interrupt grandkid, end grandkid, interrupt grandkid"
	if got := cancel(map[string]any{"sessionId": "caller", "background": true}); got != want {
		t.Errorf("with background: %s, want %s", got, want)
	}
}
