package main

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/policy"
	"galopin/internal/sessions"
)

// opencode persists its jobs and lists a dead process's as running; none of
// those may come back after a restart, by crash or by galopin.
func TestBackgroundCommandsAfterRestartIntegration(t *testing.T) {
	var cfg backendopencode.Config
	r := newPermRig(t, permRigOpts{background: true, tools: true, saveConfig: &cfg})
	r.hub.setApprove(func(*backend.PermissionRequest) string { return "once" })
	start := func(title, command string, persistent bool) backend.Session {
		t.Helper()
		s := r.session(title, "build")
		args := map[string]any{"command": command, "description": "bg", "background": true, "persistent": persistent}
		r.script(map[string]any{"toolCalls": []map[string]any{{"id": fmt.Sprintf("call_sh%d", r.next()), "name": "shell", "arguments": mustJSON2(args)}}})
		mark := r.hub.mark()
		if err := r.promptSession(s, "go"); err != nil {
			t.Fatal(err)
		}
		r.hub.wait(t, mark, 60*time.Second, "the command to count", func(e sessions.Envelope) bool {
			return e.SessionID == s.ID && e.Event.Kind == backend.EventBackground &&
				e.Event.Background.Running+e.Event.Background.Persistent == 1
		})
		r.idle(s, mark)
		r.script(nil)
		return s
	}
	listed := func(mc *machine) map[string]backend.BackgroundWork {
		t.Helper()
		res, operr := mc.Handle(r.ctx, "session.list", json.RawMessage(`{}`))
		if operr != nil {
			t.Fatalf("session.list: %+v", operr)
		}
		out := map[string]backend.BackgroundWork{}
		for _, s := range res.(map[string]any)["sessions"].([]backend.Session) {
			if s.Background != nil {
				out[s.ID] = *s.Background
			}
		}
		return out
	}
	jobs := func() string { return string(r.raw("GET", "/api/experimental/job", nil)) }

	ordinary := start("ordinary", "sleep 301", false)
	keep := start("keep", "sleep 302", true)
	if got := listed(r.mc); len(got) != 2 {
		t.Fatalf("session.list = %+v", got)
	}
	t.Cleanup(func() { _ = exec.Command("pkill", "-f", "^sleep 30[123]$").Run() })

	// crash
	mark := r.hub.mark()
	if out, err := exec.Command("pkill", "-9", "-f", fmt.Sprintf("serve --hostname .* --port %d$", r.port)).CombinedOutput(); err != nil {
		t.Fatalf("killing opencode: %v %s", err, out)
	}
	for _, s := range []backend.Session{ordinary, keep} {
		r.hub.wait(t, mark, 60*time.Second, "0/0 after the crash", func(e sessions.Envelope) bool {
			return e.SessionID == s.ID && e.Event.Kind == backend.EventBackground && e.Event.Background == (backend.BackgroundWork{})
		})
	}
	// back up, the stream reconnected and reconciled
	for end := time.Now().Add(60 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		if _, err := r.oc.ListSessions(r.ctx, r.work); err == nil {
			break
		}
		if time.Now().After(end) {
			t.Fatal("opencode did not come back")
		}
	}
	time.Sleep(3 * time.Second)
	after := start("after", "sleep 303", false)
	if got := listed(r.mc); len(got) != 1 || got[after.ID] != (backend.BackgroundWork{Running: 1}) {
		t.Errorf("session.list after the crash = %+v, want only the new command", got)
	}
	if n := strings.Count(jobs(), `"status":"running"`); n < 3 {
		t.Logf("opencode lists %d running jobs: %s", n, jobs())
	}
	for _, e := range r.hub.since(mark) {
		if e.SessionID != after.ID && e.Event.Kind == backend.EventBackground && e.Event.Background != (backend.BackgroundWork{}) {
			t.Errorf("a dead command came back: %s %+v", e.SessionID, e.Event.Background)
		}
	}

	// graceful stop, then a new galopin on the same state
	if err := r.oc.Stop(); err != nil {
		t.Fatal(err)
	}
	oc := backendopencode.New(cfg)
	if err := oc.Start(r.ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = oc.Stop() })
	r.oc = oc
	t.Logf("jobs after the restart: %s", jobs())
	if !strings.Contains(jobs(), `"running"`) {
		t.Log("opencode no longer lists old jobs as running: this test proves less")
	}
	mat := sessions.New(oc, policy.Default())
	if err := mat.Start(r.ctx); err != nil {
		t.Fatal(err)
	}
	mc := newMachine(r.mc.workspaces, oc, mat, policy.Default())
	hub := &itHub{t: t, mc: mc}
	go hub.run(mat)
	time.Sleep(3 * time.Second)
	if got := listed(mc); len(got) != 0 {
		t.Errorf("session.list on the new galopin = %+v", got)
	}
	for _, e := range hub.since(0) {
		if e.Event.Kind == backend.EventBackground && e.Event.Background != (backend.BackgroundWork{}) {
			t.Errorf("the new galopin announced %s %+v", e.SessionID, e.Event.Background)
		}
	}
}
