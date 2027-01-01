package acp

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"galopin/internal/backend"
)

// listing makes the fake agent list one session of /w with this updatedAt.
func listing(id string, at *atomic.Int64) func(*fakeAgent) {
	return func(fa *fakeAgent) {
		fa.hook = func(fa *fakeAgent, req json.RawMessage, method string, _ map[string]any) bool {
			if method != "session/list" {
				return false
			}
			fa.respond(req, map[string]any{"sessions": []any{map[string]any{"sessionId": id, "cwd": "/w",
				"updatedAt": time.Unix(at.Load(), 0).UTC().Format(time.RFC3339)}}})
			return true
		}
	}
}

func past(st *sessionState) {
	st.mu.Lock()
	st.usedAt = time.Now().Add(-time.Hour)
	st.mu.Unlock()
}

// A session is closed once unused, not while anything runs or waits in it, and
// the next use opens it again on the mode and model it had.
func TestAnIdleSessionIsClosedAndReopens(t *testing.T) {
	var at atomic.Int64
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.IdleClose = time.Minute }, listing("sess-1", &at))
	ctx := context.Background()
	s, err := b.CreateSession(ctx, "/w", backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	st, _ := b.reg.get(s.ID)
	closes := func() int { return len(fa.called("session/close")) }
	b.closeIfIdle(ctx, st)
	if closes() != 0 {
		t.Fatal("closed although just used")
	}
	for name, hold := range map[string]func(bool){
		"a turn":  func(on bool) { st.busy = on },
		"a queue": func(on bool) { st.queue = map[bool][]queuedPrompt{true: {{}}}[on] },
		"a permission": func(on bool) {
			st.pending = map[string]pendingPermission{}
			if on {
				st.pending["p"] = pendingPermission{}
			}
		},
	} {
		st.mu.Lock()
		hold(true)
		st.mu.Unlock()
		past(st)
		b.closeIfIdle(ctx, st)
		if closes() != 0 {
			t.Fatalf("closed with %s waiting", name)
		}
		st.mu.Lock()
		hold(false)
		st.mu.Unlock()
	}
	st.mu.Lock()
	st.modeID, st.modelID = "code", "m2"
	st.mu.Unlock()
	past(st)
	b.closeIfIdle(ctx, st)
	if closes() != 1 {
		t.Fatalf("session/close %d times, want 1", closes())
	}
	if err := b.Prompt(ctx, "/w", s.ID, backend.Prompt{Text: "again"}); err != nil {
		t.Fatal(err)
	}
	if len(fa.called("session/resume")) != 1 {
		t.Errorf("not opened again: %v", fa.called("session/resume"))
	}
	if m := fa.called("session/set_mode"); len(m) == 0 || m[len(m)-1]["modeId"] != "code" {
		t.Errorf("mode not put back: %v", m)
	}
	if m := fa.called("session/set_model"); len(m) == 0 || m[len(m)-1]["modelId"] != "m2" {
		t.Errorf("model not put back: %v", m)
	}
}

// What a terminal added to a closed session is read again; nothing else is.
func TestAClosedSessionATerminalAddedToIsReadAgain(t *testing.T) {
	var at atomic.Int64
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.IdleClose = time.Minute }, listing("sess-1", &at))
	ctx := context.Background()
	s, err := b.CreateSession(ctx, "/w", backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	st, _ := b.reg.get(s.ID)
	past(st)
	b.closeIfIdle(ctx, st)
	at.Store(time.Now().Add(-time.Minute).Unix())
	if _, err := b.Transcript(ctx, "/w", s.ID); err != nil {
		t.Fatal(err)
	}
	if n := len(fa.called("session/load")); n != 0 {
		t.Fatalf("unchanged, yet loaded %d times", n)
	}
	at.Store(time.Now().Add(time.Minute).Unix())
	if _, err := b.Transcript(ctx, "/w", s.ID); err != nil {
		t.Fatal(err)
	}
	if n := len(fa.called("session/load")); n != 1 {
		t.Errorf("session/load %d times, want 1", n)
	}
}

// With no lock to go by, a change of the last minutes that galopin did not make
// is another program's.
func TestOpenElsewhereByTime(t *testing.T) {
	var at atomic.Int64
	b, _ := newTestBackendCfg(t, false, func(c *Config) { c.ElsewhereWindow = 2 * time.Minute }, listing("ext", &at))
	ctx := context.Background()
	check := func(name string, want bool) {
		if got := b.OpenElsewhere(ctx, "/w", "ext"); got != want {
			t.Errorf("%s: %v, want %v", name, got, want)
		}
	}
	at.Store(time.Now().Add(-time.Hour).Unix())
	check("old", false)
	at.Store(time.Now().Unix())
	check("just changed", true)
	st, _ := b.reg.getOrCreateListed("ext", "/w")
	st.mu.Lock()
	st.wroteAt = time.Now()
	st.mu.Unlock()
	check("by our own turn", false)
	st.mu.Lock()
	st.wroteAt = time.Now().Add(-time.Minute)
	st.mu.Unlock()
	check("changed since our turn", true)
}

// Reading a session is not a write of ours: it cannot hide a terminal's.
func TestOpeningASessionHidesNoChange(t *testing.T) {
	var at atomic.Int64
	at.Store(time.Now().Unix())
	b, _ := newTestBackendCfg(t, false, func(c *Config) { c.ElsewhereWindow = 2 * time.Minute }, listing("ext", &at))
	ctx := context.Background()
	if _, _, err := b.ListSessionsComplete(ctx, "/w"); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Transcript(ctx, "/w", "ext"); err != nil {
		t.Fatal(err)
	}
	if !b.OpenElsewhere(ctx, "/w", "ext") {
		t.Error("opening it hid the change")
	}
}

// Vibe's answer for a session another Vibe has open.
func TestALockedSessionCannotBeForced(t *testing.T) {
	old := openBusyDelays
	openBusyDelays = nil
	defer func() { openBusyDelays = old }()
	b, _ := newBackend(t, func(fa *fakeAgent) {
		fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, _ map[string]any) bool {
			if method != "session/load" && method != "session/resume" {
				return false
			}
			_ = fa.conn.respond(id, nil, &rpcError{Code: -31011, Message: "This session is open in another Vibe window."})
			return true
		}
	})
	var locked *backend.OpenElsewhereError
	if err := b.Prompt(context.Background(), "/w", "ext", backend.Prompt{Text: "x"}); !errors.As(err, &locked) || locked.Force {
		t.Errorf("prompt: %v", err)
	}
}

// A restart does not make galopin's own writes read as a terminal's, and a turn
// it cut short counts as written until now.
func TestOwnWritesSurviveARestart(t *testing.T) {
	var at atomic.Int64
	plan := filepath.Join(t.TempDir(), "plan.json")
	var fake *fakeAgent // the last one started
	start := func() *Backend {
		b, fa := newTestBackendCfg(t, false, func(c *Config) {
			c.ElsewhereWindow, c.PlanPath = 2*time.Minute, plan
		}, listing("sess-1", &at))
		fake = fa
		return b
	}
	ctx := context.Background()
	first := start()
	// Only a turn of ours is a write: this one is over when it is idle again.
	if err := first.Prompt(ctx, "/w", "sess-1", backend.Prompt{Text: "x"}); err != nil {
		t.Fatal(err)
	}
	pr := <-fake.promptReqs
	fake.respond(pr.id, map[string]any{"stopReason": "end_turn"})
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if got, err := first.GetSession(ctx, "/w", "sess-1"); err == nil && got.Status == backend.StatusIdle {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the turn did not end")
		}
	}
	at.Store(time.Now().Unix())
	if start().OpenElsewhere(ctx, "/w", "sess-1") {
		t.Error("its own write read as another program's")
	}
	// A turn begun long ago and never ended: the agent wrote until it died.
	old := `{"sess-1":{"at":"2020-01-01T00:00:00Z","running":true}}`
	if err := os.WriteFile(plan+".wrote", []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	if start().OpenElsewhere(ctx, "/w", "sess-1") {
		t.Error("a turn cut short read as another program's")
	}
	if err := os.Remove(plan + ".wrote"); err != nil {
		t.Fatal(err)
	}
	if !start().OpenElsewhere(ctx, "/w", "sess-1") {
		t.Error("with nothing of ours kept it is another program's")
	}
}

// A session that ran a shell stays open where closing would end what it left
// running; one that did not is closed.
func TestASessionThatRanAShellIsKeptOpen(t *testing.T) {
	var at atomic.Int64
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.IdleClose, c.KeepShellSessions = time.Minute, true }, listing("sess-1", &at))
	ctx := context.Background()
	s, err := b.CreateSession(ctx, "/w", backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	st, _ := b.reg.get(s.ID)
	b.handleToolCall(st, map[string]any{"toolCallId": "c1", "status": "completed", "_meta": map[string]any{"tool_name": "bash", "effect_kind": "shell"}})
	past(st)
	b.closeIfIdle(ctx, st)
	if len(fa.called("session/close")) != 0 {
		t.Fatal("closed a session that ran a shell")
	}
	st.mu.Lock()
	st.usedShell = false
	st.mu.Unlock()
	b.handleToolCall(st, map[string]any{"toolCallId": "c2", "status": "completed", "_meta": map[string]any{"tool_name": "read_file"}})
	past(st)
	b.closeIfIdle(ctx, st)
	if len(fa.called("session/close")) != 1 {
		t.Fatal("a session with no shell was kept open")
	}
}

// A turn is not run on another mode or model than the session had.
func TestATurnIsRefusedWhenTheChoicesCannotBePutBack(t *testing.T) {
	var at atomic.Int64
	var failing atomic.Bool
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.IdleClose = time.Minute }, func(fa *fakeAgent) {
		listing("sess-1", &at)(fa)
		next := fa.hook
		fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
			if method == "session/set_mode" && failing.Load() {
				_ = fa.conn.respond(id, nil, &rpcError{Code: -32000, Message: "no"})
				return true
			}
			return next != nil && next(fa, id, method, p)
		}
	})
	ctx := context.Background()
	s, err := b.CreateSession(ctx, "/w", backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	st, _ := b.reg.get(s.ID)
	st.mu.Lock()
	st.modeID = "code"
	st.mu.Unlock()
	past(st)
	b.closeIfIdle(ctx, st)
	failing.Store(true)
	for range 2 {
		if err := b.Prompt(ctx, "/w", s.ID, backend.Prompt{Text: "x"}); err == nil {
			t.Fatal("sent on the wrong mode")
		}
	}
	if n := len(fa.called("session/prompt")); n != 0 {
		t.Fatalf("%d prompts reached the agent", n)
	}
	failing.Store(false)
	if err := b.Prompt(ctx, "/w", s.ID, backend.Prompt{Text: "x"}); err != nil {
		t.Fatal(err)
	}
}

// A session another program holds is said so at once; one the process before
// may still hold is waited for without keeping others from opening.
func TestOnlyAClosingProcessOfOursIsWaitedFor(t *testing.T) {
	old, window := openBusyDelays, openBusyWindow
	openBusyDelays = []time.Duration{300 * time.Millisecond, 300 * time.Millisecond}
	defer func() { openBusyDelays, openBusyWindow = old, window }()
	b, fa := newBackend(t, func(fa *fakeAgent) {
		fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, p map[string]any) bool {
			if method != "session/load" || p["sessionId"] != "held" {
				return false
			}
			_ = fa.conn.respond(id, nil, &rpcError{Code: -31011, Message: "This session is open in another Vibe window."})
			return true
		}
	})
	ctx := context.Background()
	waiting := make(chan struct{})
	go func() {
		defer close(waiting)
		_, _ = b.Transcript(ctx, "/w", "held")
	}()
	for len(fa.called("session/load")) == 0 {
		time.Sleep(time.Millisecond)
	}
	start := time.Now()
	if _, err := b.Transcript(ctx, "/w", "free"); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > 250*time.Millisecond {
		t.Errorf("another session waited %s", took)
	}
	<-waiting
	openBusyWindow = 0 // long after the start
	before := len(fa.called("session/load"))
	var locked *backend.OpenElsewhereError
	if _, err := b.Transcript(ctx, "/w", "held"); !errors.As(err, &locked) {
		t.Fatalf("held = %v", err)
	}
	if n := len(fa.called("session/load")) - before; n != 1 {
		t.Errorf("%d loads, want 1", n)
	}
}
