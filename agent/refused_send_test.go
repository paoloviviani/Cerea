package main

import (
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
)

// A prompt the backend did not send (backend.ErrNotSent): no report is lost to
// it, and no empty session is left behind.

const notSent = backend.NotSentError("opencode is still loading this folder. Send it again in a moment.")

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func (r *coordRig) refuseSends(id string, err error) {
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	if r.cb.refuse == nil {
		r.cb.refuse = map[string]error{}
	}
	r.cb.refuse[id] = err
}

func (r *coordRig) triedSends(id string) int {
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	return r.cb.tried[id]
}

func (r *coordRig) queued(id string) []reportItem {
	rs := r.mc.agentTools.reports
	rs.mu.Lock()
	defer rs.mu.Unlock()
	return append([]reportItem(nil), rs.Queue[id]...)
}

func TestARefusedReportStaysQueuedUntilItIsSent(t *testing.T) {
	r := reportRig(t)
	r.mc.agentTools.retryBase = time.Millisecond
	child := r.spawn(map[string]any{})
	r.refuseSends("caller", notSent)
	r.finishTurn(child, "Parser fixed.")
	waitFor(t, "more tries than a failed delivery gets", func() bool { return r.triedSends("caller") > maxDeliveryTries+1 })
	if q := r.queued("caller"); len(q) != 1 || q[0].Tries != 0 {
		t.Fatalf("queue = %+v, want the report kept and no try counted", q)
	}
	r.refuseSends("caller", nil)
	waitFor(t, "the delivery", func() bool { return len(r.toCaller()) == 1 })
	if p := r.toCaller()[0].prompt; !strings.Contains(p.Text, "Parser fixed.") {
		t.Errorf("delivered %q", p.Text)
	}
	quiesceReports(t, r.mc.agentTools, "caller")
}

func TestASlowDeliveryHoldsUpNoOtherSession(t *testing.T) {
	r := reportRig(t)
	at := r.mc.agentTools
	release := make(chan struct{})
	r.cb.mu.Lock()
	r.cb.blocked = map[string]chan struct{}{"caller": release}
	r.cb.mu.Unlock()
	slow := make(chan struct{})
	go func() {
		defer close(slow)
		at.enqueue("caller", reportItem{Kind: "report", Delegate: "peer", Title: "Peer", Text: "one"})
	}()
	waitFor(t, "the first delivery to start", func() bool {
		at.reports.mu.Lock()
		defer at.reports.mu.Unlock()
		return at.reports.flushing["caller"] != nil
	})
	other := make(chan struct{})
	go func() {
		defer close(other)
		at.enqueue("other", reportItem{Kind: "report", Delegate: "peer", Title: "Peer", Text: "two"})
	}()
	select {
	case <-other:
	case <-time.After(5 * time.Second):
		t.Error("another session's report waited")
	}
	close(release)
	<-slow
	<-other
	if len(r.queued("caller"))+len(r.queued("other")) != 0 {
		t.Error("reports left undelivered")
	}
}

func TestNoEmptySessionIsLeftForARefusedPrompt(t *testing.T) {
	r := targetRig(t)
	r.cb.mu.Lock()
	r.cb.checkErr = notSent
	r.cb.mu.Unlock()

	if _, err := r.call("caller", "session_spawn", map[string]any{"title": "Fixer", "prompt": "fix it"}); err == nil || !strings.Contains(err.Error(), string(notSent)) {
		t.Errorf("session_spawn = %v", err)
	}
	// a schedule's run creates its session with this op
	if _, oe := coordHandle(r, "session.create", map[string]any{"workspaceId": r.w1.ID, "title": "run"}); oe == nil || oe.Message != string(notSent) {
		t.Errorf("session.create = %+v", oe)
	}
	args := map[string]any{"workspaceId": r.w1.ID, "prompt": "p", "title": "t", "mode": "", "hop": 1, "from": fromFor("remote_s1"), "relayId": "relay-9"}
	if _, oe := coordHandle(r, "coord.spawn", args); oe == nil || !strings.Contains(oe.Message, string(notSent)) {
		t.Errorf("coord.spawn = %+v", oe)
	}
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	if len(r.cb.created) != 0 || len(r.cb.prompts) != 0 {
		t.Errorf("created %d sessions, sent %d prompts, want none", len(r.cb.created), len(r.cb.prompts))
	}
}
