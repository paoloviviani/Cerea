package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/sessions"
)

// Background commands against a real opencode: what galopin counts, that a
// command's end starts a turn, what a cancel ends, and that a subagent's
// command keeps its parent's child running.
func TestBackgroundCommandsIntegration(t *testing.T) {
	r := newPermRig(t, permRigOpts{background: true, tools: true})
	r.hub.setApprove(func(*backend.PermissionRequest) string { return "once" })

	shell := func(command string, persistent bool) map[string]any {
		args := map[string]any{"command": command, "description": "bg", "background": true}
		if persistent {
			args["persistent"] = true
		}
		return map[string]any{"id": "call_sh" + mustJSON2(r.next()), "name": "shell", "arguments": mustJSON2(args)}
	}
	get := func(id string) backend.Session {
		t.Helper()
		raw, _ := json.Marshal(map[string]any{"sessionId": id})
		res, operr := r.mc.Handle(r.ctx, "session.get", raw)
		if operr != nil {
			t.Fatalf("session.get: %+v", operr)
		}
		return res.(map[string]any)["session"].(backend.Session)
	}
	counts := func(mark int, id string, running, persistent int) {
		t.Helper()
		r.hub.wait(t, mark, 60*time.Second, "background counts", func(e sessions.Envelope) bool {
			return e.SessionID == id && e.Event.Kind == backend.EventBackground &&
				e.Event.Background == (backend.BackgroundWork{Running: running, Persistent: persistent})
		})
	}
	jobs := func() int {
		var v struct{ Data []any }
		if err := json.Unmarshal(r.raw(http.MethodGet, "/api/experimental/job", nil), &v); err != nil {
			t.Fatal(err)
		}
		return len(v.Data)
	}
	// start prompts a session to leave one command in the background and waits for
	// its turn to end.
	start := func(title string, call map[string]any, running, persistent int) (backend.Session, int) {
		t.Helper()
		s := r.session(title, "build")
		r.script(map[string]any{"toolCalls": []map[string]any{call}})
		mark := r.hub.mark()
		if err := r.promptSession(s, "go"); err != nil {
			t.Fatal(err)
		}
		counts(mark, s.ID, running, persistent)
		r.idle(s, mark)
		r.script(nil)
		return s, mark
	}
	quietAndIdle := func(mark int, id string) {
		t.Helper()
		time.Sleep(3 * time.Second)
		if st, _ := r.mat.Status(id); st != backend.StatusIdle {
			t.Errorf("status = %v, want idle", st)
		}
		last := backend.SessionStatus("")
		for _, e := range r.hub.since(mark) {
			if e.SessionID == id && e.Event.Kind == backend.EventStatus {
				last = e.Event.Status
			}
		}
		if last == backend.StatusBusy || last == backend.StatusRetry {
			t.Errorf("last status = %v", last)
		}
		// the mock answers at once, so a turn that was let run has said its word
		for _, e := range r.hub.since(mark) {
			if p := e.Event.Part; e.SessionID == id && p != nil && p.Type == backend.PartText && !p.Synthetic && p.Text == "done" {
				t.Errorf("the agent answered after the stop")
			}
		}
	}

	t.Run("a command counts, and its end starts a turn", func(t *testing.T) {
		s, mark := start("run", shell("sleep 6; echo finished-bg", false), 1, 0)
		got := get(s.ID)
		if got.Status != backend.StatusIdle || got.ChildSummary != nil || got.Background == nil || got.Background.Running != 1 {
			t.Fatalf("session = status %v, children %+v, background %+v", got.Status, got.ChildSummary, got.Background)
		}
		after := r.hub.mark()
		counts(after, s.ID, 0, 0)
		r.hub.wait(t, after, 60*time.Second, "the turn for the result", func(e sessions.Envelope) bool {
			return e.SessionID == s.ID && e.Event.Kind == backend.EventStatus && e.Event.Status == backend.StatusBusy
		})
		r.idle(s, after)
		_ = mark
		if got := get(s.ID); got.Background != nil {
			t.Errorf("background = %+v, want none", got.Background)
		}
	})

	t.Run("a command that opencode moves to the background at its timeout", func(t *testing.T) {
		call := map[string]any{"id": "call_sh" + mustJSON2(r.next()), "name": "shell",
			"arguments": mustJSON2(map[string]any{"command": "sleep 8", "description": "slow", "timeout": 2000})}
		s, _ := start("moved", call, 1, 0)
		after := r.hub.mark()
		counts(after, s.ID, 0, 0)
		r.idle(s, after)
	})

	t.Run("a persistent command, and a cancel that leaves it", func(t *testing.T) {
		s, _ := start("keep", shell("sleep 120", true), 0, 1)
		mark := r.hub.mark()
		r.cancel(s.ID, true)
		quietAndIdle(mark, s.ID)
		if b := r.mat.Background(s.ID); b == nil || b.Persistent != 1 {
			t.Errorf("background = %+v, want the persistent command kept", b)
		}
		if n := jobs(); n != 1 {
			t.Errorf("opencode lists %d jobs, want the persistent one", n)
		}
		r.raw(http.MethodDelete, "/api/session/"+s.ID, nil)
	})

	t.Run("cancel with background ends the command and the agent stays stopped", func(t *testing.T) {
		s, _ := start("cancel", shell("sleep 120", false), 1, 0)
		r.cancel(s.ID, false)
		time.Sleep(time.Second)
		if n := jobs(); n != 1 {
			t.Fatalf("a plain cancel ended the command: %d jobs", n)
		}
		mark := r.hub.mark()
		r.cancel(s.ID, true)
		counts(mark, s.ID, 0, 0)
		quietAndIdle(mark, s.ID)
		if n := jobs(); n != 0 {
			t.Errorf("opencode still lists %d jobs", n)
		}
	})

	subagent := func(marker string) (parent backend.Session, child string) {
		t.Helper()
		parent = r.session(marker, "build")
		r.taskScriptCall(marker, shell("sleep 8; echo kid-bg", false))
		mark := r.hub.mark()
		if err := r.promptSession(parent, "delegate"); err != nil {
			t.Fatal(err)
		}
		env := r.hub.wait(t, mark, 60*time.Second, "the subagent's command", func(e sessions.Envelope) bool {
			return e.SessionID != parent.ID && e.RootSessionID == parent.ID &&
				e.Event.Kind == backend.EventBackground && e.Event.Background.Running == 1
		})
		child = env.SessionID
		r.hub.wait(t, mark, 60*time.Second, "the subagent's turn to end", func(e sessions.Envelope) bool {
			return e.SessionID == child && e.Event.Kind == backend.EventStatus && e.Event.Status == backend.StatusIdle
		})
		r.idle(parent, mark)
		r.script(nil)
		return parent, child
	}

	t.Run("a subagent with a command counts as running", func(t *testing.T) {
		parent, child := subagent("SUB-ONE")
		got := get(parent.ID)
		if got.ChildSummary == nil || got.ChildSummary.Running != 1 || got.Background != nil {
			t.Fatalf("parent = children %+v, background %+v", got.ChildSummary, got.Background)
		}
		mark := r.hub.mark()
		counts(mark, child, 0, 0)
		r.idle(parent, mark) // the subagent's report, after its command
		if got := get(parent.ID); got.ChildSummary == nil || got.ChildSummary.Running != 0 {
			t.Errorf("children = %+v, want none running", got.ChildSummary)
		}
	})

	t.Run("a delegate reports only after its command", func(t *testing.T) {
		spawner := r.session("spawner", "build")
		r.script(map[string]any{
			"toolCalls": []map[string]any{{"id": "call_spawn", "name": "session_spawn",
				"arguments": mustJSON2(map[string]any{"title": "Builder", "prompt": "DEL-ONE"})}},
			"routes": []map[string]any{{"contains": "DEL-ONE", "scenario": map[string]any{
				"toolCalls": []map[string]any{shell("sleep 8; echo del-bg", false)},
				"content":   []string{"waiting"}, "chunkDelayMs": 5, "finishReason": "stop",
			}}},
		})
		mark := r.hub.mark()
		if err := r.promptSession(spawner, "delegate"); err != nil {
			t.Fatal(err)
		}
		env := r.hub.wait(t, mark, 60*time.Second, "the delegate's command", func(e sessions.Envelope) bool {
			return e.SessionID != spawner.ID && e.Event.Kind == backend.EventBackground && e.Event.Background.Running == 1
		})
		child := env.SessionID
		r.idle(backend.Session{ID: child}, mark)
		r.idle(spawner, mark)
		r.script(nil)
		report := func(e sessions.Envelope) bool {
			p := e.Event.Part
			return e.SessionID == spawner.ID && p != nil && strings.Contains(p.Text, "Report from Builder")
		}
		ended := r.hub.wait(t, mark, 60*time.Second, "the command to end", func(e sessions.Envelope) bool {
			return e.SessionID == child && e.Event.Kind == backend.EventBackground && e.Event.Background.Running == 0
		})
		r.hub.wait(t, mark, 60*time.Second, "the report", report)
		for _, e := range r.hub.since(mark) {
			if report(e) {
				t.Fatal("reported while the command was running")
			}
			if e.SessionID == child && e.Seq == ended.Seq {
				break
			}
		}
	})

	t.Run("cancel on the parent ends a subagent's command", func(t *testing.T) {
		parent, child := subagent("SUB-TWO")
		mark := r.hub.mark()
		r.cancel(parent.ID, true)
		counts(mark, child, 0, 0)
		time.Sleep(2 * time.Second)
		quietAndIdle(mark, parent.ID)
		quietAndIdle(mark, child)
		if n := jobs(); n != 0 {
			t.Errorf("opencode still lists %d jobs", n)
		}
	})
}

// cancel goes through the real session.cancel op.
func (r *permRig) cancel(id string, background bool) {
	r.t.Helper()
	raw, _ := json.Marshal(map[string]any{"sessionId": id, "background": background})
	if _, operr := r.mc.Handle(r.ctx, "session.cancel", raw); operr != nil {
		r.t.Fatalf("session.cancel: %+v", operr)
	}
}
