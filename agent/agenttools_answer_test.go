package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
)

// Answers to session_send: a session that messages another it did not spawn
// gets the final message of the turn that takes its message, once.

func (r *coordRig) send(from, to, text string) string {
	r.t.Helper()
	out, err := r.call(from, "session_send", map[string]any{"target": to, "text": text})
	if err != nil {
		r.t.Fatal(err)
	}
	return out
}

// lastSent is the last message another session sent to id, as galopin prompted it.
func (r *coordRig) lastSent(id, from string) backend.Prompt {
	r.t.Helper()
	ps := r.prompts()
	for i := len(ps) - 1; i >= 0; i-- {
		if p := ps[i]; p.session == id && p.prompt.SentBy != nil && p.prompt.SentBy.SessionID == from {
			return p.prompt
		}
	}
	r.t.Fatalf("no message from %s to %s", from, id)
	return backend.Prompt{}
}

// userMessage plays the engine putting a message into a session.
func (r *coordRig) userMessage(id, msgID string, p backend.Prompt, created time.Time) {
	r.t.Helper()
	r.ev(id, backend.Event{Kind: backend.EventMessage, Message: &backend.Message{ID: msgID, Role: "user", CreatedAt: created, SentBy: p.SentBy, ClientMessageID: p.ClientMessageID}})
}

var msgSeq int

func (r *coordRig) arrive(id, from string) string {
	r.t.Helper()
	msgSeq++
	msgID := fmt.Sprintf("u%d", msgSeq)
	r.userMessage(id, msgID, r.lastSent(id, from), time.Now())
	return msgID
}

func (r *coordRig) wrote(id, text string) {
	r.t.Helper()
	msgSeq++
	msgID := fmt.Sprintf("a%d", msgSeq)
	r.ev(id, backend.Event{Kind: backend.EventMessage, Message: &backend.Message{ID: msgID, Role: "assistant", CreatedAt: time.Now()}})
	r.ev(id, backend.Event{Kind: backend.EventPart, Part: &backend.Part{ID: msgID + "_p", MessageID: msgID, Role: "assistant", Type: backend.PartText, Text: text}})
}

// answerTurn plays the turn a message starts in an idle session.
func (r *coordRig) answerTurn(id, from, final string) {
	r.t.Helper()
	r.arrive(id, from)
	r.status(id, backend.StatusBusy)
	r.wrote(id, final)
	r.status(id, backend.StatusIdle)
}

// deliveries is what galopin delivered to id from other sessions' answers.
func (r *coordRig) deliveries(id string) []backend.Prompt {
	var out []backend.Prompt
	for _, p := range r.prompts() {
		if p.session == id && (strings.Contains(p.prompt.Preface, answerPreface) || strings.Contains(p.prompt.Preface, reportPreface)) {
			out = append(out, p.prompt)
		}
	}
	return out
}

func (r *coordRig) freed(id string) {
	r.t.Helper()
	r.status(id, backend.StatusBusy)
	r.status(id, backend.StatusIdle)
}

func (r *coordRig) wantOne(id string, want ...string) backend.Prompt {
	r.t.Helper()
	got := r.deliveries(id)
	if len(got) != 1 {
		r.t.Fatalf("deliveries to %s = %d, want 1: %+v", id, len(got), got)
	}
	for _, w := range want {
		if !strings.Contains(got[0].Text, w) {
			r.t.Errorf("delivery to %s lacks %q: %q", id, w, got[0].Text)
		}
	}
	return got[0]
}

func (r *coordRig) wantNone(id string) {
	r.t.Helper()
	if got := r.deliveries(id); len(got) != 0 {
		r.t.Fatalf("deliveries to %s = %+v, want none", id, got)
	}
}

func (r *coordRig) restart() *agentTools {
	r.t.Helper()
	at := newAgentTools(r.mc, r.mc.agentTools.host)
	at.async = func(f func()) { f() }
	at.attachState(r.stateDir)
	r.mc.agentTools = at
	r.cb.SetToolHandler(at.handle)
	return at
}

func TestAnswerComesBackOnce(t *testing.T) {
	r := reportRig(t)
	out := r.send("caller", "peer", "what is the build doing?")
	if !strings.Contains(out, `"answerComesBack":true`) {
		t.Errorf("result = %q", out)
	}
	if a := r.asks(); len(a) != 1 || a[0].Metadata["answerComesBack"] != true {
		t.Errorf("card = %+v", a)
	}
	if p := r.lastSent("peer", "caller"); !strings.Contains(p.Preface, "do not send the answer with session_send") {
		t.Errorf("preface = %q", p.Preface)
	}
	r.answerTurn("peer", "caller", "It is green.")
	p := r.wantOne("caller", "Answer from Peer (session peer):\n\nIt is green.")
	if p.SentBy.SessionID != "peer" || p.SentBy.Hop != 1 || p.Preface != answerPreface {
		t.Errorf("delivery = %+v %q", p.SentBy, p.Preface)
	}
	r.freed("caller")
	// The person goes on in the peer: that is not the caller's.
	r.status("peer", backend.StatusBusy)
	r.userMessage("peer", "typed", backend.Prompt{}, time.Now())
	r.wrote("peer", "Something private.")
	r.status("peer", backend.StatusIdle)
	r.wantOne("caller")
	if n := r.mc.agentTools.delegateCount(); n != 0 {
		t.Errorf("records left = %d", n)
	}
}

func TestEverySenderGetsItsOwnAnswer(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "one")
	r.send("other", "peer", "two")
	r.answerTurn("peer", "caller", "For the first.")
	r.wantOne("caller", "For the first.")
	r.wantNone("other")
	r.answerTurn("peer", "other", "For the second.")
	r.wantOne("other", "For the second.")
	r.wantOne("caller")
}

func TestAQueuedMessageIsAnsweredByTheTurnThatRunsIt(t *testing.T) {
	r := reportRig(t)
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "queued")
	r.wrote("peer", "Still on the old work.")
	r.status("peer", backend.StatusIdle)
	r.wantNone("caller")
	r.answerTurn("peer", "caller", "Now yours.")
	r.wantOne("caller", "Now yours.")
}

func TestAMessageFoldedIntoARunningTurnIsAnsweredByIt(t *testing.T) {
	r := reportRig(t)
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "steer")
	r.arrive("peer", "caller")
	r.wrote("peer", "Both done.")
	r.status("peer", backend.StatusIdle)
	r.wantOne("caller", "Both done.")
}

func TestATurnWithNoTextDoesNotSendAnOlderOne(t *testing.T) {
	r := reportRig(t)
	r.status("peer", backend.StatusBusy)
	r.wrote("peer", "An older answer.")
	r.status("peer", backend.StatusIdle)
	r.send("caller", "peer", "and now?")
	r.arrive("peer", "caller")
	r.freed("peer")
	p := r.wantOne("caller", "(finished with no message)")
	if strings.Contains(p.Text, "older") {
		t.Errorf("stale text sent: %q", p.Text)
	}
}

func TestTheAnswerWaitsForBackgroundWork(t *testing.T) {
	r, ts := committeeRig(t)
	r.send("caller", "peer", "build it")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.background("peer", 1, 0)
	r.wrote("peer", "Waiting for the build.")
	r.status("peer", backend.StatusIdle)
	r.wantNone("caller")
	r.background("peer", 0, 0)
	r.status("peer", backend.StatusBusy)
	r.wrote("peer", "Build passed.")
	r.status("peer", backend.StatusIdle)
	r.wantOne("caller", "Build passed.")

	// a subagent, with no turn following it
	r.freed("caller")
	r.addSession(r.w1, "psub", "Sub", "peer")
	r.send("caller", "peer", "again")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.status("psub", backend.StatusBusy)
	r.wrote("peer", "Asked a subagent.")
	r.status("peer", backend.StatusIdle)
	if n := len(r.deliveries("caller")); n != 1 {
		t.Fatalf("answered with a subagent running: %d", n)
	}
	r.status("psub", backend.StatusIdle)
	for _, f := range ts.fns {
		f()
	}
	if got := r.deliveries("caller"); len(got) != 2 || !strings.Contains(got[1].Text, "Asked a subagent.") {
		t.Fatalf("deliveries = %+v", got)
	}
}

func TestAFailedTurnIsSaidToTheSender(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "try")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.ev("peer", backend.Event{Kind: backend.EventError, ErrorMessage: "provider down"})
	r.status("peer", backend.StatusIdle)
	p := r.wantOne("caller", "Peer (session peer) failed before it answered: provider down")
	if p.Preface != answerPreface || p.SentBy.Hop != 1 {
		t.Errorf("delivery = %+v %q", p.SentBy, p.Preface)
	}
}

func TestAnErrorOfAnEarlierTurnDoesNotLeak(t *testing.T) {
	r := reportRig(t)
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "queued")
	r.ev("peer", backend.Event{Kind: backend.EventError, ErrorMessage: "not yours"})
	r.status("peer", backend.StatusIdle)
	r.answerTurn("peer", "caller", "Fine.")
	p := r.wantOne("caller", "Fine.")
	if strings.Contains(p.Text, "not yours") {
		t.Errorf("leaked: %q", p.Text)
	}
}

func TestAStopSendsNoAnswer(t *testing.T) {
	for _, taken := range []bool{false, true} {
		r := reportRig(t)
		r.status("peer", backend.StatusBusy)
		r.send("caller", "peer", "stop me")
		if taken {
			r.arrive("peer", "caller")
		}
		r.mc.agentTools.noteStopped("peer")
		r.status("peer", backend.StatusIdle)
		// the next turn is the person's
		r.status("peer", backend.StatusBusy)
		r.wrote("peer", "Private.")
		r.status("peer", backend.StatusIdle)
		r.wantNone("caller")
		if n := r.mc.agentTools.delegateCount(); n != 0 {
			t.Errorf("taken=%v: records left = %d", taken, n)
		}
	}
}

func TestHopIsCarriedToTheHopLimit(t *testing.T) {
	r := reportRig(t)
	from, to := "caller", "peer"
	for hop := 1; hop <= maxHop+1; hop++ {
		before := len(r.asks())
		r.send(from, to, "your turn")
		a := r.asks()
		if len(a) != before+1 || a[len(a)-1].Metadata["hop"] != hop {
			t.Fatalf("hop %d: cards = %+v", hop, a[before:])
		}
		if hop > maxHop {
			break
		}
		r.answerTurn(to, from, "mine")
		// the answer arrives in the sender, at the message's hop
		p := r.lastSent(from, to)
		if p.SentBy.Hop != hop {
			t.Fatalf("answer hop = %d, want %d", p.SentBy.Hop, hop)
		}
		r.arrive(from, to)
		r.status(from, backend.StatusBusy)
		r.status(from, backend.StatusIdle)
		// the answer itself asked for none
		if n := r.mc.agentTools.delegateCount(); n != 0 {
			t.Fatalf("an answer left %d record(s)", n)
		}
	}
}

func TestADelegateIsAnsweredByItsSpawner(t *testing.T) {
	r := reportRig(t)
	child := r.spawn(map[string]any{})
	r.finishTurn(child, "Started.")
	r.freed("caller")
	r.send(child, "caller", "which branch?")
	r.answerTurn("caller", child, "main")
	r.wantOne(child, "Answer from Caller (session caller):\n\nmain")
}

func TestASpawnerAndAPeerWaitingOnOneDelegate(t *testing.T) {
	r := reportRig(t)
	child := r.spawn(map[string]any{})
	r.status(child, backend.StatusBusy)
	r.send("peer", child, "a question")
	r.wrote(child, "For the spawner.")
	r.status(child, backend.StatusIdle)
	r.wantOne("caller", "For the spawner.")
	r.wantNone("peer")
	r.freed("caller")
	r.answerTurn(child, "peer", "For the peer.")
	r.wantOne("peer", "For the peer.")
	r.wantOne("caller")
}

func TestACommitteeDoesNotAbsorbAnOutsidersAnswer(t *testing.T) {
	r, _ := committeeRig(t)
	ids, _, err := r.committee(map[string]any{"title": "Q", "question": "?", "profiles": []string{"", ""}})
	if err != nil {
		t.Fatal(err)
	}
	r.send("peer", ids[0], "and for me?")
	r.answerTurn(ids[0], "peer", "Forty two.")
	r.wantOne("peer", "Answer from", "Forty two.")
	r.wantNone("caller")
	r.finishTurn(ids[1], "Seven.")
	r.wantOne("caller", "2 of 2 members answered.", "Forty two.")
}

func TestAQueuedAnswerSurvivesARestart(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	r.status("caller", backend.StatusBusy)
	r.answerTurn("peer", "caller", "kept")
	r.restart()
	r.status("caller", backend.StatusIdle)
	r.wantOne("caller", "kept")
}

// inTranscript is a message the target got while nobody was watching.
func (r *coordRig) inTranscript(id, from string) {
	r.t.Helper()
	p := r.lastSent(id, from)
	r.say(id, "user", p.Text, time.Now())
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	t := r.cb.transcripts[id]
	t[len(t)-1].Message.SentBy, t[len(t)-1].Message.ClientMessageID = p.SentBy, p.ClientMessageID
}

func TestATurnFinishedWhileDownIsAnswered(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	r.inTranscript("peer", "caller")
	r.completed("peer", "done in the dark")
	at := r.restart()
	at.recover(context.Background())
	r.wantOne("caller", "done in the dark")
	at.recover(context.Background())
	r.wantOne("caller")
}

func TestAnUntakenAskOutlivesARestartOfARunningTarget(t *testing.T) {
	r := reportRig(t)
	r.setStatus("peer", backend.StatusBusy)
	r.cb.mu.Lock()
	p := r.cb.sessions["peer"]
	p.Status = backend.StatusBusy
	r.cb.sessions["peer"] = p
	r.cb.mu.Unlock()
	r.send("caller", "peer", "q")
	at := r.restart()
	at.recover(context.Background())
	r.wantNone("caller")
	r.status("peer", backend.StatusIdle)
	r.answerTurn("peer", "caller", "late")
	r.wantOne("caller", "late")
}

// An idle target's waiting message did not survive, or its answer cannot be told.
func TestAnUntakenAskOfAnIdleTargetIsSaidLostAfterARestart(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	r.restart().recover(context.Background())
	r.wantOne("caller", "cut short by a restart")
}

func TestAnotherMessageOfTheSameSenderTakesNoAsk(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	other := r.lastSent("peer", "caller")
	other.ClientMessageID = "ask_old"
	r.userMessage("peer", "old", other, time.Now())
	r.freed("peer")
	r.wantNone("caller")
	r.answerTurn("peer", "caller", "the new one")
	r.wantOne("caller", "the new one")
}

func TestADeletedTargetIsSaidToItsAskers(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	r.send("caller", "peer", "q again")
	if _, operr := r.mc.opUserSessionDelete(context.Background(), []byte(`{"sessionId":"peer"}`)); operr != nil {
		t.Fatal(operr)
	}
	p := r.wantOne("caller", "Peer (session peer) was deleted before it answered.")
	if strings.Count(p.Text, "deleted") != 1 || p.Preface != answerPreface {
		t.Errorf("delivery = %q %q", p.Text, p.Preface)
	}
}

func TestACleanedUpTargetIsSaidToItsAskers(t *testing.T) {
	r := reportRig(t)
	child := r.spawn(map[string]any{"report": false})
	r.status(child, backend.StatusBusy)
	r.send("peer", child, "q")
	if _, err := r.call("caller", "session_cleanup", map[string]any{"target": child}); err != nil {
		t.Fatal(err)
	}
	r.wantOne("peer", "was deleted before it answered.")
}

func TestADeletedAskerIsForgotten(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	if _, operr := r.mc.opUserSessionDelete(context.Background(), []byte(`{"sessionId":"caller"}`)); operr != nil {
		t.Fatal(operr)
	}
	if n := r.mc.agentTools.delegateCount(); n != 0 {
		t.Fatalf("records left = %d", n)
	}
}

func TestADeletedSpawnerLeavesTheOthersWaiting(t *testing.T) {
	r := reportRig(t)
	child := r.spawn(map[string]any{})
	r.send("peer", child, "q")
	if _, operr := r.mc.opUserSessionDelete(context.Background(), []byte(`{"sessionId":"caller"}`)); operr != nil {
		t.Fatal(operr)
	}
	r.answerTurn(child, "peer", "still here")
	r.wantOne("peer", "still here")
}

func TestARefusedSendWaitsForNothing(t *testing.T) {
	r := reportRig(t)
	r.cb.refuse = map[string]error{"peer": errors.New("no")}
	if _, err := r.call("caller", "session_send", map[string]any{"target": "peer", "text": "q"}); err == nil {
		t.Fatal("sent")
	}
	if n := r.mc.agentTools.delegateCount(); n != 0 {
		t.Fatalf("records left = %d", n)
	}
}

func TestASubagentSenderGetsNoAnswer(t *testing.T) {
	r := reportRig(t)
	r.addSession(r.w1, "sub", "Sub", "caller")
	out := r.send("sub", "peer", "q")
	if strings.Contains(out, "answerComesBack") || r.mc.agentTools.delegateCount() != 0 {
		t.Errorf("result = %q, records = %d", out, r.mc.agentTools.delegateCount())
	}
	cards := r.asks()
	if slices.ContainsFunc(cards, func(a backend.PermissionRequest) bool { return a.Metadata["answerComesBack"] != nil }) {
		t.Errorf("cards = %+v", cards)
	}
}

// typed is a user message as the engine puts it in the transcript, text and all.
func (r *coordRig) typed(id, msgID, text string, synthetic bool) {
	r.t.Helper()
	r.ev(id, backend.Event{Kind: backend.EventMessage, Message: &backend.Message{ID: msgID, Role: "user", CreatedAt: time.Now()}})
	r.ev(id, backend.Event{Kind: backend.EventPart, Part: &backend.Part{ID: msgID + "_p", MessageID: msgID, Role: "user", Type: backend.PartText, Text: text, Synthetic: synthetic}})
}

// ahead: the materializer has applied every event before the observer sees one.
func (r *coordRig) ahead(id string, evs ...backend.Event) {
	r.t.Helper()
	dir, _, _ := r.mc.resolveSession(id)
	for _, e := range evs {
		r.mc.mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{WorkspaceDir: dir, SessionID: id, Event: e})
	}
	for len(r.mc.mat.Events()) > 0 {
		r.mc.agentTools.observe(<-r.mc.mat.Events())
	}
}

func statusEvent(s backend.SessionStatus) backend.Event {
	return backend.Event{Kind: backend.EventStatus, Status: s}
}

func userEvent(msgID string, p backend.Prompt) backend.Event {
	return backend.Event{Kind: backend.EventMessage, Message: &backend.Message{ID: msgID, Role: "user", CreatedAt: time.Now(), SentBy: p.SentBy, ClientMessageID: p.ClientMessageID}}
}

func (r *coordRig) queue(id string, ids ...string) {
	r.t.Helper()
	q := []backend.QueuedPrompt{}
	for _, i := range ids {
		q = append(q, backend.QueuedPrompt{ID: i})
	}
	r.ev(id, backend.Event{Kind: backend.EventQueue, Queued: q})
}

// completed is a finished assistant message in the transcript only.
func (r *coordRig) completed(id, text string) {
	r.t.Helper()
	r.say(id, "assistant", text, time.Now())
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	t := r.cb.transcripts[id]
	now := time.Now()
	t[len(t)-1].Message.CompletedAt = &now
}

// queueingBackend lists waiting prompts and lets one be withdrawn, steering
// (opencode) or not (ACP).
type queueingBackend struct {
	*coordBackend
	steer bool
}

func (q queueingBackend) Capabilities() backend.Capabilities {
	c := q.coordBackend.Capabilities()
	c.Queue, c.Steer = true, q.steer
	return c
}

func (q queueingBackend) Dequeue(context.Context, string, string, string) error { return nil }

// heldAnswer leaves caller's message answered by a turn that ended with a
// command running.
func heldAnswer(t *testing.T) *coordRig {
	r, _ := committeeRig(t)
	r.send("caller", "peer", "q")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.background("peer", 1, 0)
	r.wrote("peer", "For caller.")
	r.status("peer", backend.StatusIdle)
	r.wantNone("caller")
	return r
}

func TestANextSendersTurnSeenLateIsNotTheAnswer(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "one")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.send("other", "peer", "two")
	r.wrote("peer", "For caller.")
	r.ahead("peer", statusEvent(backend.StatusIdle), userEvent("m2", r.lastSent("peer", "other")), statusEvent(backend.StatusBusy))
	r.wrote("peer", "SECRET for other.")
	r.status("peer", backend.StatusIdle)
	if p := r.wantOne("caller", "For caller."); strings.Contains(p.Text, "SECRET") {
		t.Errorf("caller got %q", p.Text)
	}
	r.wantOne("other", "SECRET for other.")
}

func TestAPersonsTurnSeenLateIsNotTheAnswer(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "one")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.wrote("peer", "For caller.")
	r.ahead("peer", statusEvent(backend.StatusIdle), userEvent("m2", backend.Prompt{}), statusEvent(backend.StatusBusy))
	r.wrote("peer", "PRIVATE.")
	r.status("peer", backend.StatusIdle)
	if p := r.wantOne("caller", "For caller."); strings.Contains(p.Text, "PRIVATE") {
		t.Errorf("caller got %q", p.Text)
	}
}

func TestAnAnswerGivenOutlivesTheCleanupOfItsSession(t *testing.T) {
	r := reportRig(t)
	child := r.spawn(map[string]any{"report": false})
	r.send("peer", child, "q")
	r.status("peer", backend.StatusBusy)
	r.answerTurn(child, "peer", "the answer")
	if n := len(r.queued("peer")); n != 1 {
		t.Fatalf("queued = %d", n)
	}
	if _, err := r.call("caller", "session_cleanup", map[string]any{"target": child}); err != nil {
		t.Fatal(err)
	}
	r.status("peer", backend.StatusIdle)
	r.wantOne("peer", "the answer")
}

func TestAWithdrawnMessageIsSaidToItsSender(t *testing.T) {
	r := reportRig(t)
	r.mc.useBack(queueingBackend{r.cb, true})
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "withdrawn")
	id := r.lastSent("peer", "caller").ClientMessageID
	r.queue("peer", id)
	raw, _ := json.Marshal(map[string]string{"sessionId": "peer", "id": id})
	if _, operr := r.mc.Handle(context.Background(), "session.dequeue", raw); operr != nil {
		t.Fatal(operr)
	}
	r.queue("peer")
	r.status("peer", backend.StatusIdle)
	r.wantOne("caller", "did not answer: your message was withdrawn before it was read.")
	if n := r.mc.agentTools.delegateCount(); n != 0 {
		t.Errorf("records left = %d", n)
	}
}

func TestAFailedTurnSaysWhatItDroppedFromItsInbox(t *testing.T) {
	r := reportRig(t)
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "waiting")
	r.queue("peer", r.lastSent("peer", "caller").ClientMessageID)
	r.ev("peer", backend.Event{Kind: backend.EventError, ErrorMessage: "provider down"})
	r.status("peer", backend.StatusIdle)
	r.queue("peer")
	r.wantOne("caller", "Peer (session peer) failed before it answered: provider down")
	if n := r.mc.agentTools.delegateCount(); n != 0 {
		t.Errorf("records left = %d", n)
	}
}

// ACP sends a waiting prompt after a failed turn, unlisting it first.
func TestAQueuedMessageSentAfterAFailedTurnIsAnswered(t *testing.T) {
	r := reportRig(t)
	r.mc.useBack(queueingBackend{r.cb, false})
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "waiting")
	r.queue("peer", r.lastSent("peer", "caller").ClientMessageID)
	r.ev("peer", backend.Event{Kind: backend.EventError, ErrorMessage: "not yours"})
	r.status("peer", backend.StatusIdle)
	r.queue("peer")
	r.answerTurn("peer", "caller", "Yours.")
	if p := r.wantOne("caller", "Yours."); strings.Contains(p.Text, "not yours") {
		t.Errorf("leaked: %q", p.Text)
	}
}

func TestARestartNeverSendsAnOlderAnswer(t *testing.T) {
	r := reportRig(t)
	r.say("peer", "assistant", "OLD PRIVATE ANSWER", t0)
	r.send("caller", "peer", "q")
	r.mc.agentTools.noteMessage("peer", userEvent("peer:t5:user", r.lastSent("peer", "caller")).Message)
	r.setStatus("peer", backend.StatusIdle)
	r.restart().recover(context.Background())
	if p := r.wantOne("caller", "cut short by a restart"); strings.Contains(p.Text, "OLD PRIVATE") {
		t.Errorf("stale: %q", p.Text)
	}
}

func TestATurnCutShortByARestartIsNotAnAnswer(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	r.inTranscript("peer", "caller")
	r.say("peer", "assistant", "half of a thought", time.Now())
	at := r.restart()
	at.recover(context.Background())
	p := r.wantOne("caller", "Peer (session peer) was cut short by a restart before it answered.")
	if strings.Contains(p.Text, "half") {
		t.Errorf("partial text sent: %q", p.Text)
	}
	if n := at.delegateCount(); n != 0 {
		t.Errorf("records left = %d", n)
	}
}

func TestASendAfterARestartIntoARunningTurnIsAnsweredOnce(t *testing.T) {
	r := reportRig(t)
	child := r.spawn(map[string]any{"report": false})
	r.status(child, backend.StatusBusy)
	r.restart().recover(context.Background())
	r.send("peer", child, "steer")
	r.arrive(child, "peer")
	r.wrote(child, "the answer")
	r.status(child, backend.StatusIdle)
	r.wantOne("peer", "the answer")
	r.status(child, backend.StatusBusy)
	r.wrote(child, "PRIVATE")
	r.status(child, backend.StatusIdle)
	r.wantOne("peer", "the answer")
}

func TestASendRightAfterAStopIsAnswered(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.mc.agentTools.noteStopped("peer")
	r.send("other", "peer", "after the stop")
	var fs []func()
	r.mc.agentTools.async = func(f func()) { fs = append(fs, f) }
	r.ahead("peer", statusEvent(backend.StatusIdle), userEvent("m2", r.lastSent("peer", "other")), statusEvent(backend.StatusBusy))
	r.mc.agentTools.async = func(f func()) { f() }
	for _, f := range fs {
		f()
	}
	r.wrote("peer", "for other")
	r.status("peer", backend.StatusIdle)
	r.wantOne("other", "for other")
	r.wantNone("caller")
}

// The turn the engine starts with the news of the ended command continues the
// held one, whether or not the person steers into it.
func TestTheNewsTurnAnswersForAHeldOne(t *testing.T) {
	for _, steered := range []bool{false, true} {
		r := heldAnswer(t)
		r.background("peer", 0, 0)
		r.status("peer", backend.StatusBusy)
		r.typed("peer", "news", "<shell ended>", true)
		if steered {
			r.typed("peer", "steer", "and be brief", false)
		}
		r.wrote("peer", "Build passed.")
		r.status("peer", backend.StatusIdle)
		if p := r.wantOne("caller", "Build passed."); strings.Contains(p.Text, "For caller.") {
			t.Errorf("steered=%v: %q", steered, p.Text)
		}
	}
}

func TestAPersonsMessageWhileHeldSettlesTheAnswer(t *testing.T) {
	r := heldAnswer(t)
	r.typed("peer", "typed", "something else", false)
	r.status("peer", backend.StatusBusy)
	r.wrote("peer", "PRIVATE")
	r.background("peer", 0, 0)
	r.status("peer", backend.StatusIdle)
	r.freed("peer")
	if p := r.wantOne("caller", "For caller."); strings.Contains(p.Text, "PRIVATE") {
		t.Errorf("caller got %q", p.Text)
	}
}

// What an earlier process left is not answered by events alone: until the
// recovery could read the transcript, a turn may be anybody's.
func TestAnAskNotRecoveredYetIsNotAnsweredWithALaterTurn(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "q")
	r.arrive("peer", "caller")
	r.setStatus("peer", backend.StatusIdle)
	r.cb.failList = true
	at := r.restart()
	var again []func()
	at.afterFunc = func(_ time.Duration, f func()) { again = append(again, f) }
	at.recover(context.Background())
	r.cb.failList = false
	r.status("peer", backend.StatusBusy)
	r.wrote("peer", "PRIVATE")
	r.status("peer", backend.StatusIdle)
	r.wantNone("caller")
	if len(again) != 1 {
		t.Fatalf("retries armed = %d, want 1", len(again))
	}
	again[0]()
	if got := r.deliveries("caller"); len(got) != 1 || strings.Contains(got[0].Text, "PRIVATE") {
		t.Fatalf("deliveries = %+v", got)
	}
}

func TestAWithdrawalThatLostToDeliveryKeepsTheAnswer(t *testing.T) {
	r := reportRig(t)
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "q")
	id := r.lastSent("peer", "caller").ClientMessageID
	r.queue("peer", id)
	done := r.mc.agentTools.withdrawing("peer", id)
	done(true) // the engine says yes, and delivers it
	r.arrive("peer", "caller")
	r.queue("peer")
	r.wrote("peer", "the answer")
	r.status("peer", backend.StatusIdle)
	r.wantOne("caller", "the answer")
}

func TestAMessageDroppedDuringAFailedWithdrawalIsSaid(t *testing.T) {
	r := reportRig(t)
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "q")
	id := r.lastSent("peer", "caller").ClientMessageID
	r.queue("peer", id)
	done := r.mc.agentTools.withdrawing("peer", id)
	r.queue("peer")
	r.wantNone("caller")
	done(false)
	r.wantOne("caller", "dropped before it was read")
}

func TestACleanupThatStopsButCannotDeleteTellsTheAskers(t *testing.T) {
	r := reportRig(t)
	child := r.spawn(map[string]any{"report": false})
	r.status(child, backend.StatusBusy)
	r.send("peer", child, "q")
	r.cb.failDelete = map[string]bool{child: true}
	if _, err := r.call("caller", "session_cleanup", map[string]any{"target": child}); err != nil {
		t.Fatal(err)
	}
	r.wantOne("peer", "was stopped before it answered.")
}

func TestAReminderBeforeThePersonsWordsIsNoNews(t *testing.T) {
	r, _ := committeeRig(t)
	r.send("caller", "peer", "q")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.background("peer", 1, 0)
	r.wrote("peer", "For caller.")
	r.status("peer", backend.StatusIdle)
	r.status("peer", backend.StatusBusy)
	r.ev("peer", backend.Event{Kind: backend.EventMessage, Message: &backend.Message{ID: "typed", Role: "user", CreatedAt: time.Now()}})
	for i, syn := range []bool{true, false} {
		r.ev("peer", backend.Event{Kind: backend.EventPart, Part: &backend.Part{ID: fmt.Sprintf("typed:%d", i), MessageID: "typed", Role: "user", Type: backend.PartText, Text: "x", Synthetic: syn}})
	}
	r.wrote("peer", "PRIVATE")
	r.background("peer", 0, 0)
	r.status("peer", backend.StatusIdle)
	r.wantOne("caller", "For caller.")
}

// replied plays the reply of an engine that announces no message for it (goose,
// Vibe): only its parts.
func (r *coordRig) replied(id, msgID, text string) {
	r.t.Helper()
	r.ev(id, backend.Event{Kind: backend.EventPart, Part: &backend.Part{ID: msgID + "_p", MessageID: msgID, Role: "assistant", Type: backend.PartText, Text: text}})
}

// toolUpdate plays a tool call of a message going on.
func (r *coordRig) toolUpdate(id, msgID string, status backend.ToolStatus) {
	r.t.Helper()
	r.ev(id, backend.Event{Kind: backend.EventPart, Part: &backend.Part{ID: msgID + "_tool", MessageID: msgID, Role: "assistant", Type: backend.PartTool, Tool: "bash", CallID: "call_0", ToolStatus: status}})
}

func TestAReplyKnownByItsPartsAloneIsTheAnswer(t *testing.T) {
	r := reportRig(t)
	r.send("caller", "peer", "hello")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.replied("peer", "r1", "It is green.")
	r.status("peer", backend.StatusIdle)
	r.wantOne("caller", "It is green.")
}

func TestQueuedMessagesAnsweredByPartsAloneKeepTheirOwnTurn(t *testing.T) {
	r := reportRig(t)
	r.userMessage("peer", "typed", backend.Prompt{ClientMessageID: "c1"}, time.Now())
	r.status("peer", backend.StatusBusy)
	r.send("caller", "peer", "first")
	r.send("other", "peer", "second")
	r.replied("peer", "r0", "for the person")
	r.status("peer", backend.StatusIdle)
	r.wantNone("caller")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.replied("peer", "r1", "for the first")
	r.status("peer", backend.StatusIdle)
	r.wantNone("other")
	r.arrive("peer", "other")
	r.status("peer", backend.StatusBusy)
	r.status("peer", backend.StatusIdle) // no reply: not an older one
	if p := r.wantOne("caller", "for the first"); strings.Contains(p.Text, "person") {
		t.Errorf("the caller got another turn's text: %q", p.Text)
	}
	if p := r.wantOne("other", "finished with no message"); strings.Contains(p.Text, "first") {
		t.Errorf("the other got another turn's text: %q", p.Text)
	}
}

// A command of an old reply can end after the newer one was written.
func TestALatePartOfAnOldReplyIsNotTheNewestMessage(t *testing.T) {
	r := reportRig(t)
	r.wrote("peer", "an old reply")
	old := fmt.Sprintf("a%d", msgSeq)
	r.send("caller", "peer", "hello")
	r.arrive("peer", "caller")
	r.status("peer", backend.StatusBusy)
	r.wrote("peer", "It is green.")
	r.toolUpdate("peer", old, backend.ToolCompleted)
	r.status("peer", backend.StatusIdle)
	r.wantOne("caller", "It is green.")
}

// The same on an engine that announces no reply: the old one was there before the
// message, or was written while it waited.
func TestALatePartOfAnUnannouncedReplyDoesNotHideTheNextOne(t *testing.T) {
	for _, waiting := range []bool{false, true} {
		r := reportRig(t)
		r.mc.useBack(queueingBackend{r.cb, false})
		r.userMessage("peer", "typed", backend.Prompt{ClientMessageID: "c1"}, time.Now())
		r.status("peer", backend.StatusBusy)
		if waiting {
			r.send("caller", "peer", "hello")
		}
		r.replied("peer", "r1", "for the person")
		r.status("peer", backend.StatusIdle)
		if !waiting {
			r.cb.transcripts["peer"] = []backend.TranscriptEntry{{Message: backend.Message{ID: "r1", Role: "assistant"}}}
			r.send("caller", "peer", "hello")
		}
		r.arrive("peer", "caller")
		r.status("peer", backend.StatusBusy)
		r.toolUpdate("peer", "r1", backend.ToolRunning)
		r.replied("peer", "r2", "It is green.")
		r.toolUpdate("peer", "r1", backend.ToolCompleted)
		r.status("peer", backend.StatusIdle)
		if got := r.deliveries("caller"); len(got) != 1 || !strings.Contains(got[0].Text, "It is green.") {
			t.Errorf("waiting %v: %+v", waiting, got)
		}
	}
}
