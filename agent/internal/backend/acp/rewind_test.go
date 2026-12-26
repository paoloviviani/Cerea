package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

func runTurnIn(t *testing.T, b *Backend, fa *fakeAgent, events <-chan backend.BackendEvent, dir, sid, text, entry string) {
	t.Helper()
	if err := b.Prompt(context.Background(), dir, sid, backend.Prompt{Text: text}); err != nil {
		t.Fatal(err)
	}
	pr := <-fa.promptReqs
	<-fa.promptParams
	userEcho(fa, sid, entry, text)
	fa.respond(pr.id, map[string]any{"stopReason": "end_turn"})
	drainEvents(t, events, sid, 5*time.Second, isIdle)
}

func userIDsIn(t *testing.T, b *Backend, dir, sid string) []string {
	t.Helper()
	tr, err := b.Transcript(context.Background(), dir, sid)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range tr.Messages {
		if e.Message.Role == "user" {
			out = append(out, e.Message.ID)
		}
	}
	return out
}

func userEcho(fa *fakeAgent, sid, entry, text string) {
	fa.update(sid, map[string]any{"sessionUpdate": "user_message_chunk", "messageId": entry, "content": map[string]any{"type": "text", "text": text}})
}

// runTurn sends a prompt, has the agent echo it with its own id and end the turn.
func runTurn(t *testing.T, b *Backend, fa *fakeAgent, events <-chan backend.BackendEvent, sid, text, entry string) {
	t.Helper()
	if err := b.Prompt(context.Background(), "/work", sid, backend.Prompt{Text: text}); err != nil {
		t.Fatal(err)
	}
	pr := <-fa.promptReqs
	<-fa.promptParams
	userEcho(fa, sid, entry, text)
	fa.update(sid, map[string]any{"sessionUpdate": "agent_message_chunk", "messageId": "a-" + entry, "content": map[string]any{"type": "text", "text": "re: " + text}})
	fa.respond(pr.id, map[string]any{"stopReason": "end_turn"})
	drainEvents(t, events, sid, 5*time.Second, isIdle)
}

func userIDs(t *testing.T, b *Backend, sid string) []string {
	t.Helper()
	tr, err := b.Transcript(context.Background(), "/work", sid)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range tr.Messages {
		if e.Message.Role == "user" {
			out = append(out, e.Message.ID)
		}
	}
	return out
}

func TestRevertRewindsByTheAgentsOwnEntryIDAndTruncatesTheTranscript(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Rewind = true })
	var rewound map[string]any
	fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
		if method == "_rewind/to" {
			rewound = p
			fa.respond(id, map[string]any{"messageContent": "x", "restoredPaths": []any{}, "restoreErrors": []any{}})
			return true
		}
		return false
	}
	caps := b.Capabilities()
	if !caps.Revert || !caps.RevertFiles || caps.Unrevert {
		t.Fatalf("caps %+v", caps)
	}
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	runTurn(t, b, fa, events, sess.ID, "one", "e1")
	runTurn(t, b, fa, events, sess.ID, "two", "e2")
	users := userIDs(t, b, sess.ID)
	if len(users) != 2 {
		t.Fatalf("the echo duplicated the user message: %v", users)
	}
	if err := b.Revert(ctx, t.TempDir(), sess.ID, users[1]); err != nil {
		t.Fatal(err)
	}
	if rewound["messageId"] != "e2" || rewound["restoreFiles"] != true {
		t.Fatalf("rewind params = %v", rewound)
	}
	if got := userIDs(t, b, sess.ID); len(got) != 1 || got[0] != users[0] {
		t.Fatalf("after the rollback: %v", got)
	}
	if err := b.Unrevert(ctx, "/work", sess.ID); err == nil {
		t.Fatal("unrevert worked")
	}
	if err := b.Revert(ctx, t.TempDir(), sess.ID, "nope"); err == nil {
		t.Fatal("an unknown message was rolled back")
	}
}

func TestForkNamesTheUserMessageOfTheChosenTurnAndCopiesTheHistory(t *testing.T) {
	// an agent without session/close: the fork cannot be reloaded, galopin's copy stands
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Fork = true }, func(fa *fakeAgent) {
		fa.capsFn = func(caps map[string]any) { delete(caps["sessionCapabilities"].(map[string]any), "close") }
	})
	var forkParams map[string]any
	fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
		if method == "session/fork" {
			forkParams = p
			fa.respond(id, map[string]any{"sessionId": "forked-1", "configOptions": []any{}})
			return true
		}
		return false
	}
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	runTurn(t, b, fa, events, sess.ID, "one", "e1")
	runTurn(t, b, fa, events, sess.ID, "two", "e2")
	tr, _ := b.Transcript(ctx, "/work", sess.ID)
	var firstAssistant string
	for _, e := range tr.Messages {
		if e.Message.Role == "assistant" && firstAssistant == "" {
			firstAssistant = e.Message.ID
		}
	}
	child, err := b.Fork(ctx, "/work", sess.ID, firstAssistant, "Fork: x")
	if err != nil {
		t.Fatal(err)
	}
	if getMap(forkParams, "_meta")["messageId"] != "e1" {
		t.Fatalf("fork params = %v, want _meta.messageId e1 (the user message of the chosen answer's turn)", forkParams)
	}
	if child.ID != "forked-1" || child.Title != "Fork: x" {
		t.Fatalf("child = %+v", child)
	}
	if got := userIDs(t, b, child.ID); len(got) != 1 {
		t.Fatalf("the fork's history = %v", got)
	}
}

func TestSubagentToolCallBecomesATaskCardAndAChildSession(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Subagents = true })
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	if err := b.Prompt(ctx, "/work", sess.ID, backend.Prompt{Text: "delegate"}); err != nil {
		t.Fatal(err)
	}
	pr := <-fa.promptReqs
	<-fa.promptParams
	call := func(status string, meta map[string]any) {
		fa.update(sess.ID, map[string]any{"sessionUpdate": "tool_call_update", "toolCallId": "c1", "kind": "think", "title": "Starting scout",
			"status": status, "rawInput": map[string]any{"task": "look around", "agent": "explore"}, "_meta": meta})
	}
	call("in_progress", map[string]any{"effect_kind": "subagent", "agent": "explore", "task": "look around"})
	call("completed", map[string]any{"effect_kind": "subagent", "agent": "explore", "task": "look around", "child_session_id": "child-1", "response": "found it", "turn_count": 3})
	fa.respond(pr.id, map[string]any{"stopReason": "end_turn"})
	drainEvents(t, events, sess.ID, 5*time.Second, isIdle)

	tr, _ := b.Transcript(ctx, "/work", sess.ID)
	var card *backend.Part
	for _, e := range tr.Messages {
		for i, p := range e.Parts {
			if p.Type == backend.PartTool {
				card = &e.Parts[i]
			}
		}
	}
	if card == nil || card.Tool != "task" || card.SubtaskSessionID != "child-1" || card.Input["subagent_type"] != "explore" {
		t.Fatalf("card = %+v", card)
	}
	kids, _ := b.Children(ctx, "/work", sess.ID)
	if len(kids) != 1 || kids[0].ID != "child-1" || kids[0].ParentID != sess.ID || kids[0].Status != backend.StatusIdle {
		t.Fatalf("children = %+v", kids)
	}
	ctr, err := b.Transcript(ctx, "/work", "child-1")
	if err != nil || len(ctr.Messages) != 2 || ctr.Messages[1].Parts[0].Text != "found it" {
		t.Fatalf("child transcript = %+v, %v", ctr, err)
	}
	if !b.Capabilities().Children {
		t.Fatal("children off")
	}
	list, _ := b.ListSessions(ctx, "/work")
	for _, s := range list {
		if s.ID == "child-1" {
			t.Fatal("the child is listed as a session")
		}
	}
}

func TestRewindPathsOutsideTheWorkspaceOrThroughSymlinksAreRefused(t *testing.T) {
	root := t.TempDir()
	home := t.TempDir()
	bashrc := filepath.Join(home, ".bashrc")
	if err := os.WriteFile(bashrc, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(bashrc, filepath.Join(root, "link.txt")); err != nil {
		t.Skip("no symlinks")
	}
	if err := os.Symlink(home, filepath.Join(root, "linkdir")); err != nil {
		t.Skip("no symlinks")
	}
	if err := os.WriteFile(filepath.Join(root, "ok.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	b := New(Config{Protect: func(_, p string) bool { return filepath.Base(p) == ".env" }})
	for name, p := range map[string]string{
		"outside":                 bashrc,
		"parent escape":           filepath.Join(root, "..", "elsewhere.txt"),
		"a symlink to a file":     filepath.Join(root, "link.txt"),
		"through a symlinked dir": filepath.Join(root, "linkdir", "new.txt"),
		"protected":               filepath.Join(root, ".env"),
	} {
		if err := b.checkRewindPaths(root, []string{p}); err == nil {
			t.Errorf("%s: %s was accepted", name, p)
		}
	}
	for _, p := range []string{filepath.Join(root, "ok.txt"), "ok.txt", filepath.Join(root, "sub", "deleted", "new.go")} {
		if err := b.checkRewindPaths(root, []string{p}); err != nil {
			t.Errorf("%s refused: %v", p, err)
		}
	}
}

func TestRevertWithAnEscapingPreviewNeverCallsRewindTo(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Rewind = true })
	root := t.TempDir()
	toCalls := 0
	fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
		switch method {
		case "_rewind/preview":
			fa.respond(id, map[string]any{"paths": []any{"/etc/passwd"}})
			return true
		case "_rewind/to":
			toCalls++
		}
		return false
	}
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, root, backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	runTurnIn(t, b, fa, events, root, sess.ID, "one", "e1")
	users := userIDsIn(t, b, root, sess.ID)
	if err := b.Revert(ctx, root, sess.ID, users[0]); err == nil || toCalls != 0 {
		t.Fatalf("revert = %v, rewind/to called %d times", err, toCalls)
	}
	if len(userIDsIn(t, b, root, sess.ID)) != 1 {
		t.Fatal("the transcript changed although nothing was rewound")
	}
}

func TestRestoreErrorsAreReturnedAndTheHistoryStillRolledBack(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Rewind = true })
	fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
		if method == "_rewind/to" {
			fa.respond(id, map[string]any{"messageContent": "x", "restoreErrors": []any{"cannot write a.txt"}})
			return true
		}
		return false
	}
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	runTurn(t, b, fa, events, sess.ID, "one", "e1")
	runTurn(t, b, fa, events, sess.ID, "two", "e2")
	users := userIDs(t, b, sess.ID)
	err := b.Revert(ctx, t.TempDir(), sess.ID, users[1])
	var partial *backend.PartialRevertError
	if !errors.As(err, &partial) || !strings.Contains(partial.Detail, "a.txt") {
		t.Fatalf("revert = %v", err)
	}
	if len(userIDs(t, b, sess.ID)) != 1 {
		t.Fatal("the history was not rolled back")
	}
}

func TestPromptDuringARewindIsQueuedAndSentAfterIt(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Rewind = true })
	hold := make(chan struct{})
	fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
		if method == "_rewind/to" {
			go func() { <-hold; fa.respond(id, map[string]any{"messageContent": "x"}) }()
			return true
		}
		return false
	}
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	runTurn(t, b, fa, events, sess.ID, "one", "e1")
	users := userIDs(t, b, sess.ID)
	done := make(chan error, 1)
	go func() { done <- b.Revert(ctx, t.TempDir(), sess.ID, users[0]) }()
	deadline := time.After(5 * time.Second)
	for !b.sessionBusy(sess.ID) {
		select {
		case <-deadline:
			t.Fatal("the rewind never reserved the session")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if err := b.Prompt(ctx, "/work", sess.ID, backend.Prompt{Text: "meanwhile", ClientMessageID: "q1"}); err != nil {
		t.Fatalf("a prompt during a rewind must queue: %v", err)
	}
	if err := b.RunCommand(ctx, "/work", sess.ID, backend.CommandRun{Name: "help"}); !errors.Is(err, backend.ErrSessionBusy) {
		t.Fatalf("a command during a rewind = %v", err)
	}
	if err := b.Revert(ctx, t.TempDir(), sess.ID, users[0]); !errors.Is(err, backend.ErrSessionBusy) {
		t.Fatalf("a second rewind = %v", err)
	}
	noPrompt(t, fa, "a prompt reached the agent during the rewind")
	close(hold)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// what was typed meanwhile goes out once the rewind is done
	select {
	case <-fa.promptReqs:
	case <-time.After(5 * time.Second):
		t.Fatal("the prompt queued during the rewind was never sent")
	}
}

func TestOnlyTheFirstMatchingEchoIsAbsorbed(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Rewind = true })
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	if err := b.Prompt(ctx, "/work", sess.ID, backend.Prompt{Text: "hello there"}); err != nil {
		t.Fatal(err)
	}
	pr := <-fa.promptReqs
	<-fa.promptParams
	userEcho(fa, sess.ID, "e1", "hello there")    // the echo: absorbed
	userEcho(fa, sess.ID, "e2", "something else") // another user chunk: a real message
	userEcho(fa, sess.ID, "e3", "hello there")    // a second echo: a real message
	fa.respond(pr.id, map[string]any{"stopReason": "end_turn"})
	drainEvents(t, events, sess.ID, 5*time.Second, isIdle)
	if got := userIDs(t, b, sess.ID); len(got) != 3 {
		t.Fatalf("user messages = %v, want the prompt plus the two extra chunks", got)
	}
	st, _ := b.reg.get(sess.ID)
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.entryIDs[st.userMsgID] != "e1" {
		t.Fatalf("entry ids = %v", st.entryIDs)
	}
}

func TestRevertRefusesANonUserMessageAndReopensAnInactiveSession(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Rewind = true })
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	runTurn(t, b, fa, events, sess.ID, "one", "e1")
	tr, _ := b.Transcript(ctx, "/work", sess.ID)
	var asst string
	for _, e := range tr.Messages {
		if e.Message.Role == "assistant" {
			asst = e.Message.ID
		}
	}
	if err := b.Revert(ctx, t.TempDir(), sess.ID, asst); err == nil {
		t.Fatal("an assistant message was a rollback target")
	}
	// the agent restarted: the session is not active, and is reopened before the rewind
	b.reg.deactivateAll()
	before := len(fa.called("session/load")) + len(fa.called("session/resume"))
	_ = b.Revert(ctx, t.TempDir(), sess.ID, userIDs(t, b, sess.ID)[0])
	if after := len(fa.called("session/load")) + len(fa.called("session/resume")); after <= before {
		t.Fatal("an inactive session was rewound without being reopened")
	}
}

func TestForkInheritsThePermissionSelectorAndSubagentsEmitAndAreDeletedWithTheParent(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Fork = true; c.Subagents = true })
	fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
		if method == "session/fork" {
			fa.respond(id, map[string]any{"sessionId": "forked-1", "configOptions": []any{}})
			return true
		}
		return false
	}
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	_ = b.SetPermissionMode(ctx, "/work", sess.ID, permrules.Deny) // Plan
	runTurn(t, b, fa, events, sess.ID, "one", "e1")
	child, err := b.Fork(ctx, "/work", sess.ID, "", "Fork")
	if err != nil {
		t.Fatal(err)
	}
	if b.PermissionMode(child.ID) != permrules.Deny {
		t.Fatalf("the fork is on %v, want Plan like its parent", b.PermissionMode(child.ID))
	}

	// a subagent: status changes are announced, and it goes with its parent
	if err := b.Prompt(ctx, "/work", sess.ID, backend.Prompt{Text: "delegate"}); err != nil {
		t.Fatal(err)
	}
	pr := <-fa.promptReqs
	<-fa.promptParams
	fa.update(sess.ID, map[string]any{"sessionUpdate": "tool_call_update", "toolCallId": "c1", "kind": "think", "status": "in_progress",
		"_meta": map[string]any{"effect_kind": "subagent", "task": "look", "agent": "x", "child_session_id": "kid-1"}})
	fa.respond(pr.id, map[string]any{"stopReason": "end_turn"})
	var sawBusy, sawIdle bool
	deadline := time.After(5 * time.Second)
	for !(sawBusy && sawIdle) {
		select {
		case e := <-events:
			if e.SessionID == "kid-1" && e.Event.Kind == backend.EventSession && e.Event.Session != nil {
				sawBusy = sawBusy || e.Event.Session.Status == backend.StatusBusy
				sawIdle = sawIdle || e.Event.Session.Status == backend.StatusIdle
			}
		case <-deadline:
			t.Fatalf("child session events: busy %v idle %v", sawBusy, sawIdle)
		}
	}
	if err := b.Prompt(ctx, "/work", "kid-1", backend.Prompt{Text: "hi"}); err == nil {
		t.Fatal("a subagent's session was prompted")
	}
	b.cfg.DeleteExtension = true
	if err := b.DeleteSession(ctx, "/work", sess.ID); err != nil {
		t.Fatal(err)
	}
	if _, ok := b.reg.get("kid-1"); ok {
		t.Fatal("the subagent outlived its parent")
	}
}

func TestAnAttachmentsOnlyPromptsEchoIsStillTheTurnsEntryID(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Rewind = true })
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	if err := b.Prompt(ctx, "/work", sess.ID, backend.Prompt{Text: ""}); err != nil {
		t.Fatal(err)
	}
	pr := <-fa.promptReqs
	<-fa.promptParams
	fa.update(sess.ID, map[string]any{"sessionUpdate": "user_message_chunk", "messageId": "img1", "content": map[string]any{"type": "image", "data": "x", "mimeType": "image/png"}})
	fa.respond(pr.id, map[string]any{"stopReason": "end_turn"})
	drainEvents(t, events, sess.ID, 5*time.Second, isIdle)
	st, _ := b.reg.get(sess.ID)
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.entryIDs[st.userMsgID] != "img1" {
		t.Fatalf("entry ids = %v", st.entryIDs)
	}
}

func TestEchoMatchesAnEmptyPromptOnItsFirstEcho(t *testing.T) {
	if !echoMatches("whatever the agent echoes", "") || echoMatches("a", "b") || !echoMatches("  b  ", "b") {
		t.Fatal("echoMatches")
	}
}

// A fork whose reload fails keeps galopin's copy of the history it shares.
func TestForkReloadFailureKeepsTheCopiedHistory(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.Fork = true })
	fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
		switch method {
		case "session/fork":
			fa.respond(id, map[string]any{"sessionId": "forked-1", "configOptions": []any{}})
			return true
		case "session/load":
			if p["sessionId"] == "forked-1" {
				_ = fa.conn.respond(id, nil, &rpcError{Code: -32603, Message: "boom"})
				return true
			}
		}
		return false
	}
	ctx := context.Background()
	sess, _ := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	events, _ := b.Subscribe(ctx)
	runTurn(t, b, fa, events, sess.ID, "one", "e1")
	child, err := b.Fork(ctx, "/work", sess.ID, "", "Fork")
	if err != nil {
		t.Fatal(err)
	}
	if got := userIDs(t, b, child.ID); len(got) != 1 {
		t.Fatalf("the fork lost its history when the reload failed: %v", got)
	}
}

func TestPairUserMessages(t *testing.T) {
	mine := func(texts ...string) []namedUser {
		var out []namedUser
		for _, s := range texts {
			out = append(out, namedUser{text: s})
		}
		return out
	}
	theirs := func(texts ...string) []replayedUser {
		var out []replayedUser
		for i, s := range texts {
			out = append(out, replayedUser{id: fmt.Sprintf("e%d", i+1), text: s})
		}
		return out
	}
	for name, c := range map[string]struct {
		mine   []namedUser
		theirs []replayedUser
		want   []string
	}{
		"plain":                              {mine("one", "two"), theirs("one", "two"), []string{"e1", "e2"}},
		"added text around":                  {mine(" one "), theirs("<ctx>\n\none\n\n[attachment]"), []string{"e1"}},
		"text that only contains the prompt": {mine("/help"), theirs("fix what /help says"), []string{""}},
		"identical prompts":                  {mine("continue", "continue", "continue"), theirs("continue", "continue", "continue"), []string{"e1", "e2", "e3"}},
		"an extra agent message":             {mine("one", "two"), theirs("one", "scheduled", "two"), []string{"e1", "e3"}},
		"an extra identical one":             {mine("continue", "continue"), theirs("continue", "continue", "continue"), []string{"", ""}},
		"missing at the agent":               {mine("go", "/help", "stop"), theirs("go", "stop"), []string{"e1", "", "e2"}},
		"one of identical texts is missing":  {mine("go", "continue", "continue", "continue"), theirs("go", "continue", "continue"), []string{"e1", "", "", ""}},
		"attachments only":                   {mine("", "look"), theirs("", "look"), []string{"e1", "e2"}},
		"no text never matches text":         {mine(""), theirs("look"), []string{""}},
		"nothing replayed":                   {mine("one"), nil, []string{""}},
		"an anchor settles identical prompts": {
			[]namedUser{{text: "continue"}, {text: "continue", id: "e2"}, {text: "continue"}},
			theirs("continue", "continue", "continue"), []string{"e1", "e2", "e3"},
		},
		"nothing pairs across an anchor": {
			[]namedUser{{text: "a"}, {text: "b", id: "e1"}},
			theirs("b", "a"), []string{"", "e1"},
		},
		"an anchor the agent does not list": {
			[]namedUser{{text: "a", id: "gone"}, {text: "b"}},
			theirs("a", "b"), []string{"", "e2"},
		},
	} {
		if got := pairUserMessages(c.mine, c.theirs); !slices.Equal(got, c.want) {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
	}
}

// silentTurn is a turn of an agent that does not echo the prompt (Vibe 3.2.9).
func silentTurn(t *testing.T, b *Backend, fa *fakeAgent, events <-chan backend.BackendEvent, sid, text string) {
	t.Helper()
	if err := b.Prompt(context.Background(), "/work", sid, backend.Prompt{Text: text}); err != nil {
		t.Fatal(err)
	}
	pr := <-fa.promptReqs
	<-fa.promptParams
	fa.update(sid, map[string]any{"sessionUpdate": "agent_message_chunk", "messageId": "a-" + text, "content": map[string]any{"type": "text", "text": "re: " + text}})
	fa.respond(pr.id, map[string]any{"stopReason": "end_turn"})
	drainEvents(t, events, sid, 5*time.Second, isIdle)
}

// silentSession is a session with two turns whose agent names the user messages only when
// session/load replays them, along with everything else a replay carries.
func silentSession(t *testing.T, cfg func(*Config), hook func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool) (*Backend, *fakeAgent, <-chan backend.BackendEvent, string) {
	t.Helper()
	b, fa := newTestBackendCfg(t, false, cfg)
	fa.hook = hook
	chunk := func(kind, id, text string) map[string]any {
		return map[string]any{"sessionUpdate": kind, "messageId": id, "content": map[string]any{"type": "text", "text": text}}
	}
	fa.replay = []map[string]any{
		chunk("user_message_chunk", "e1", "on"),
		chunk("user_message_chunk", "e1", "e"),
		chunk("agent_message_chunk", "r1", "re: one"),
		{"sessionUpdate": "tool_call", "toolCallId": "old", "title": "x", "kind": "read", "status": "completed"},
		{"sessionUpdate": "session_info_update", "title": "Replayed title"},
		{"sessionUpdate": "usage_update", "used": 5, "size": 10},
		chunk("user_message_chunk", "e2", "two"),
		chunk("agent_message_chunk", "r2", "re: two"),
	}
	ctx := context.Background()
	sess, err := b.CreateSession(ctx, "/work", backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	events, _ := b.Subscribe(ctx)
	silentTurn(t, b, fa, events, sess.ID, "one")
	silentTurn(t, b, fa, events, sess.ID, "two")
	return b, fa, events, sess.ID
}

func transcriptJSON(t *testing.T, b *Backend, sid string) string {
	t.Helper()
	tr, err := b.Transcript(context.Background(), "/work", sid)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(tr)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func noEvent(t *testing.T, events <-chan backend.BackendEvent) {
	t.Helper()
	select {
	case e := <-events:
		t.Fatalf("an event went out: %+v", e.Event)
	default:
	}
}

func TestRevertAsksTheAgentForTheIDOfAMessageItDidNotEcho(t *testing.T) {
	var rewound []string
	b, fa, events, sid := silentSession(t, func(c *Config) { c.Rewind = true },
		func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
			if method == "_rewind/to" {
				rewound = append(rewound, getStr(p, "messageId"))
			}
			return false
		})
	ctx := context.Background()
	users := userIDs(t, b, sid)
	if err := b.Revert(ctx, t.TempDir(), sid, users[1]); err != nil {
		t.Fatal(err)
	}
	loads := fa.called("session/load")
	if len(loads) != 1 || len(getSlice(loads[0], "mcpServers")) != 0 || !slices.Equal(rewound, []string{"e2"}) {
		t.Fatalf("loads %v, rewound %v", loads, rewound)
	}
	if got := userIDs(t, b, sid); len(got) != 1 || got[0] != users[0] {
		t.Fatalf("after the rollback: %v", got)
	}
	// the other message was named by the same replay: no second load
	for len(events) > 0 {
		<-events
	}
	if err := b.Revert(ctx, t.TempDir(), sid, users[0]); err != nil {
		t.Fatal(err)
	}
	if len(fa.called("session/load")) != 1 || !slices.Equal(rewound, []string{"e2", "e1"}) {
		t.Fatalf("loads %d, rewound %v", len(fa.called("session/load")), rewound)
	}
}

func TestNamingTheMessagesChangesNothingAndEmitsNothing(t *testing.T) {
	b, _, events, sid := silentSession(t, func(c *Config) { c.Rewind = true }, nil)
	before := transcriptJSON(t, b, sid)
	st, _ := b.reg.get(sid)
	st.mu.Lock()
	title, user := st.title, st.messages[0].Message.ID
	st.mu.Unlock()
	for len(events) > 0 {
		<-events
	}
	if err := b.learnEntryIDs(context.Background(), "/work", st, user); err != nil {
		t.Fatal(err)
	}
	noEvent(t, events)
	if after := transcriptJSON(t, b, sid); after != before {
		t.Fatalf("the replay changed the transcript:\n%s\n%s", before, after)
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.title != title || st.usage != nil || st.naming != nil || st.entryIDs[user] != "e1" {
		t.Fatalf("title %q usage %v naming %v ids %v", st.title, st.usage, st.naming, st.entryIDs)
	}
}

func TestForkAsksTheAgentForTheIDOfAMessageItDidNotEcho(t *testing.T) {
	var forkParams map[string]any
	b, _, _, sid := silentSession(t, func(c *Config) { c.Fork = true },
		func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
			if method == "session/fork" {
				forkParams = p
				fa.respond(id, map[string]any{"sessionId": "forked-1", "configOptions": []any{}})
				return true
			}
			return false
		})
	if _, err := b.Fork(context.Background(), "/work", sid, userIDs(t, b, sid)[1], "Fork"); err != nil {
		t.Fatal(err)
	}
	if getMap(forkParams, "_meta")["messageId"] != "e2" {
		t.Fatalf("fork params = %v", forkParams)
	}
}

func TestAFailedNamingLoadLeavesTheTranscriptAndSaysSo(t *testing.T) {
	rewinds := 0
	b, _, _, sid := silentSession(t, func(c *Config) { c.Rewind = true },
		func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
			switch method {
			case "session/load":
				fa.update(getStr(p, "sessionId"), map[string]any{"sessionUpdate": "user_message_chunk", "messageId": "e1", "content": map[string]any{"type": "text", "text": "one"}})
				_ = fa.conn.respond(id, nil, &rpcError{Code: -32603, Message: "boom"})
				return true
			case "_rewind/to":
				rewinds++
			}
			return false
		})
	before := transcriptJSON(t, b, sid)
	err := b.Revert(context.Background(), t.TempDir(), sid, userIDs(t, b, sid)[0])
	if err == nil || !strings.Contains(err.Error(), "boom") || rewinds != 0 {
		t.Fatalf("revert = %v, %d rewinds", err, rewinds)
	}
	if after := transcriptJSON(t, b, sid); after != before {
		t.Fatalf("the transcript changed:\n%s\n%s", before, after)
	}
	st, _ := b.reg.get(sid)
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.naming != nil || st.rewinding {
		t.Fatal("the session was left held")
	}
}

func TestRevertSaysWhenTheAgentDoesNotListTheMessage(t *testing.T) {
	b, fa, _, sid := silentSession(t, func(c *Config) { c.Rewind = true }, nil)
	fa.replay = nil
	err := b.Revert(context.Background(), t.TempDir(), sid, userIDs(t, b, sid)[0])
	if err == nil || !strings.Contains(err.Error(), "does not list it") || len(fa.called("_rewind/to")) != 0 {
		t.Fatalf("revert = %v", err)
	}
}
