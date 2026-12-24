package opencode

import (
	"context"
	"encoding/json"
	"testing"

	"galopin/internal/backend"
)

// A subagent's report is a synthetic message opencode injects into its parent;
// it must reach the transcript as an automatic message, never as the user's
// prompt, and a galopin preface must fold into the next user message instead.
func TestAdaptSubagentReportIsASyntheticMessage(t *testing.T) {
	st := newAsmState()
	st.isPreface = func(id string) bool { return id == "msg_pref" }
	st.adapt("session.inbox.enqueued", 1, map[string]any{"sessionID": "ses_p", "inboxID": "msg_rep",
		"item": map[string]any{"type": "synthetic", "payload": map[string]any{"text": `<subagent sessionID="ses_c" state="completed">done</subagent>`}}})
	frames := st.adapt("session.inbox.delivered", 2, map[string]any{"sessionID": "ses_p", "inboxID": "msg_rep"})
	if len(frames) != 2 || frames[0].typ != "message.updated" || frames[1].typ != "message.part.updated" {
		t.Fatalf("frames = %+v, want the message and one part", frames)
	}
	part := frames[1].props["part"].(map[string]any)
	if part["synthetic"] != true || part["text"] == "" {
		t.Errorf("part = %v, want a synthetic text part", part)
	}

	st.adapt("session.inbox.enqueued", 3, map[string]any{"sessionID": "ses_p", "inboxID": "msg_pref",
		"item": map[string]any{"type": "synthetic", "payload": map[string]any{"text": "[preface]"}}})
	if f := st.adapt("session.inbox.delivered", 4, map[string]any{"sessionID": "ses_p", "inboxID": "msg_pref"}); len(f) != 0 {
		t.Errorf("a preface announced %d frames on its own, want none", len(f))
	}
	st.adapt("session.inbox.enqueued", 5, map[string]any{"sessionID": "ses_p", "inboxID": "msg_u",
		"item": map[string]any{"type": "user", "payload": map[string]any{"text": "hello"}}})
	frames = st.adapt("session.inbox.delivered", 6, map[string]any{"sessionID": "ses_p", "inboxID": "msg_u"})
	if len(frames) != 4 || frames[3].typ != queueFrame {
		t.Fatalf("user frames = %d, want message + synthetic preface + text + the queue clearing", len(frames))
	}
	if frames[1].props["part"].(map[string]any)["synthetic"] != true || frames[2].props["part"].(map[string]any)["text"] != "hello" {
		t.Errorf("preface not folded ahead of the text: %+v", frames)
	}
}

// The tool call that starts a child names it in its metadata, which links the
// panel's row to the child session.
func TestAdaptSubagentToolLinksTheChild(t *testing.T) {
	st := newAsmState()
	st.adapt("session.tool.input.started", 1, map[string]any{"sessionID": "ses_p", "assistantMessageID": "m1", "id": "c1", "name": "subagent"})
	f := st.adapt("session.tool.success", 2, map[string]any{"sessionID": "ses_p", "assistantMessageID": "m1", "id": "c1",
		"content":  []any{map[string]any{"type": "text", "text": "working in the background"}},
		"metadata": map[string]any{"sessionID": "ses_c", "status": "running"}})
	p := partFromMap(f[0].props["part"].(map[string]any))
	if p.Tool != "task" || p.SubtaskSessionID != "ses_c" {
		t.Errorf("part = tool %q child %q, want task linked to ses_c", p.Tool, p.SubtaskSessionID)
	}
}

// opencode 2 numbers text and reasoning parts each from 0: both get an id that
// tells the kind, live and in the transcript, so one never replaces the other.
func TestReasoningAndTextPartsDoNotShareAnID(t *testing.T) {
	st := newAsmState()
	r := st.adapt("session.reasoning.started", 1, map[string]any{"sessionID": "s", "assistantMessageID": "m", "ordinal": 0})
	x := st.adapt("session.text.started", 2, map[string]any{"sessionID": "s", "assistantMessageID": "m", "ordinal": 0})
	rid := r[0].props["part"].(map[string]any)["id"]
	xid := x[0].props["part"].(map[string]any)["id"]
	if rid == xid {
		t.Fatalf("reasoning and text both have part id %v", rid)
	}
	parts := assistantParts("s", map[string]any{"id": "m", "content": []any{
		map[string]any{"type": "reasoning", "text": "think"}, map[string]any{"type": "text", "text": "say"}}})
	if parts[0].(map[string]any)["id"] != rid || parts[1].(map[string]any)["id"] != xid {
		t.Errorf("transcript ids %v / %v differ from the live ids %v / %v", parts[0].(map[string]any)["id"], parts[1].(map[string]any)["id"], rid, xid)
	}
}

func TestModeReminderIsNotThePersonsText(t *testing.T) {
	parts := userParts("m", "s", "hello\n<system-reminder>\nPlan mode.\n</system-reminder>", nil, nil)
	if len(parts) != 2 {
		t.Fatalf("parts = %v, want the synthetic reminder and the text", parts)
	}
	if parts[1].(map[string]any)["text"] != "hello" || parts[0].(map[string]any)["synthetic"] != true {
		t.Errorf("parts = %v", parts)
	}
}

func TestAnAskIsAnsweredThroughItsOwnSession(t *testing.T) {
	st := newAsmState()
	st.adapt("permission.asked", 1, map[string]any{"id": "per_1", "sessionID": "ses_child", "action": "shell", "resources": []any{"ls"}})
	if got := st.sessionOfAsk("per_1", "ses_root"); got != "ses_child" {
		t.Errorf("answered through %q, want the child that raised it", got)
	}
	if got := st.sessionOfAsk("per_unknown", "ses_root"); got != "ses_root" {
		t.Errorf("an unknown request falls back to the caller's session, got %q", got)
	}
}

func TestAnInterruptForgetsWhatTheSessionLeftHalfDone(t *testing.T) {
	st := newAsmState()
	st.adapt("session.tool.input.started", 1, map[string]any{"sessionID": "s", "assistantMessageID": "m", "id": "c", "name": "shell"})
	st.adapt("session.tool.called", 2, map[string]any{"sessionID": "s", "assistantMessageID": "m", "id": "c", "input": map[string]any{"command": "x"}})
	st.adapt("session.step.started", 3, map[string]any{"sessionID": "s", "assistantMessageID": "m", "agent": "build", "model": map[string]any{"id": "x", "providerID": "p"}})
	st.adapt("permission.asked", 4, map[string]any{"id": "per", "sessionID": "s", "action": "shell", "resources": []any{"x"}})
	st.adapt("session.execution.interrupted", 5, map[string]any{"sessionID": "s", "reason": "user"})
	if len(st.tools)+len(st.inputs)+len(st.started)+len(st.toolSess)+len(st.askSession) != 0 {
		t.Errorf("left behind: tools %v inputs %v started %v asks %v", st.tools, st.inputs, st.started, st.askSession)
	}
	st.adapt("permission.asked", 6, map[string]any{"id": "per2", "sessionID": "s", "action": "shell", "resources": []any{"y"}})
	st.adapt("permission.replied", 7, map[string]any{"sessionID": "s", "requestID": "per2", "reply": "once"})
	if len(st.askSession) != 0 {
		t.Errorf("a replied ask is still remembered: %v", st.askSession)
	}
}

func TestReconnectResyncsKnownSessionsButNotTheFirstConnection(t *testing.T) {
	b := New(Config{})
	b.asm.dirs["ses_1"] = "/ws"
	out := make(chan backend.BackendEvent, 4)
	b.resyncKnownSessions(out)
	if len(out) != 0 {
		t.Fatal("the first connection must not resync")
	}
	b.resyncKnownSessions(out)
	if len(out) != 1 {
		t.Fatalf("a reconnect sent %d resyncs, want 1", len(out))
	}
	if ev := <-out; ev.SessionID != "ses_1" || ev.Event.Kind != backend.EventResync || ev.WorkspaceDir != "/ws" {
		t.Errorf("event = %+v", ev)
	}
}

func TestOnlyATrailingReminderBlockIsNotThePersonsText(t *testing.T) {
	mid := userParts("m", "s", "see <system-reminder>x</system-reminder> in the docs, then do it", nil, nil)
	if len(mid) != 1 || mid[0].(map[string]any)["synthetic"] == true {
		t.Errorf("a literal tag in the middle of the person's text was split off: %v", mid)
	}
}

// The shell tool's workdir is in the tool input, not in the ask: the adapter must
// carry it onto the ask galopin decides (a relative word is read from it).
func TestAShellAsksWorkdirComesFromTheToolInput(t *testing.T) {
	b := New(Config{})
	out := make(chan backend.BackendEvent, 8)
	frame := func(typ string, data map[string]any) {
		raw, _ := json.Marshal(map[string]any{"id": "evt", "created": 1, "type": typ, "location": map[string]any{"directory": "/ws"}, "data": data})
		b.handleSSEData(context.Background(), string(raw), out)
	}
	frame("session.tool.input.started", map[string]any{"sessionID": "s", "assistantMessageID": "m", "id": "c", "name": "shell"})
	frame("session.tool.called", map[string]any{"sessionID": "s", "assistantMessageID": "m", "id": "c",
		"input": map[string]any{"command": "cat id_rsa", "workdir": "/elsewhere"}})
	frame("permission.asked", map[string]any{"id": "per", "sessionID": "s", "action": "shell", "resources": []any{"cat id_rsa"},
		"source": map[string]any{"messageID": "m", "id": "c"}})
	var req *backend.PermissionRequest
	for len(out) > 0 {
		if ev := <-out; ev.Event.Kind == backend.EventPermissionAsked {
			req = ev.Event.Request
		}
	}
	if req == nil {
		t.Fatal("no permission.asked came out of the adapter")
	}
	if req.Metadata["command"] != "cat id_rsa" || req.Metadata["workdir"] != "/elsewhere" {
		t.Errorf("metadata = %v, want the command and the workdir of the tool input", req.Metadata)
	}
}
