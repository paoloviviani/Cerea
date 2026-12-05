package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/decide"
	"galopin/internal/policy"
)

// A denial never stops the agent's turn (ADR 0097 amendment): a refusal from
// the floor, the owner's --deny, Plan, a Secret-rules class or the person's own
// Deny is "do without this tool call". Against the real, pinned opencode (mock
// LLM): the model's NEXT request carries the refusal as the tool's error, so
// the turn went on, and it carries a reason the model can act on. opencode 2
// halts the turn on a rejection that has no message, which is what a person's
// Deny used to send. Gated behind GALOPIN_OPENCODE_IT=1.

type mockEntry struct {
	Headers map[string]string `json:"headers"`
}

func mockEntries(t *testing.T, origin string) []mockEntry {
	t.Helper()
	resp, err := http.Get(origin + "/__control/request-headers")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var p struct {
		Requests []mockEntry `json:"requests"`
	}
	_ = json.Unmarshal(raw, &p)
	return p.Requests
}

// denyRun makes one refused call and returns what the model saw next: whether a
// second completion request came at all (the loop went on) and the tool result
// it carried.
func denyRun(t *testing.T, r *permRig, s backend.Session, tool string, args map[string]any, answer func(ask *backend.PermissionRequest)) (continued bool, toolResult string) {
	t.Helper()
	resp, err := http.Post(r.mock+"/__control/reset-requests", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	ask, _, mark := r.tryCall(s, tool, args)
	if ask != nil {
		if answer == nil {
			t.Fatalf("%s raised a card %+v, want a refusal with none", tool, ask)
		}
		answer(ask)
	}
	r.idle(s, mark)
	for _, e := range r.hub.since(mark) {
		if e.SessionID == s.ID && e.Event.Kind == backend.EventError {
			t.Errorf("the turn ended in an error: %+v", e.Event)
		}
	}
	// the turn's last request is the one that carried the tool result
	var last string
	n := 0
	for _, e := range mockEntries(t, r.mock) {
		n++
		last = e.Headers["x-body-last-tool-result"]
	}
	return n >= 2, last
}

func wantRefusal(t *testing.T, label string, continued bool, result string, wants ...string) {
	t.Helper()
	if !continued {
		t.Errorf("%s: the turn stopped: the model was never asked again (tool result %q)", label, result)
		return
	}
	for _, w := range wants {
		if !strings.Contains(result, w) {
			t.Errorf("%s: the model's tool result %q lacks %q", label, result, w)
		}
	}
}

func TestDenyContinuesTheTurn(t *testing.T) {
	r := newPermRig(t, permRigOpts{perm: policy.Permission{Deny: []string{"secrets"}}, tools: true})
	r.mc.protected = decide.NewProtected(filepath.Join(r.root, "home"), r.stateDir)
	write := func(name string) map[string]any {
		return map[string]any{"path": filepath.Join(r.work, name), "content": "x"}
	}
	reject := func(msg string) func(*backend.PermissionRequest) {
		return func(ask *backend.PermissionRequest) { r.rejectWith(r.cur, ask.ID, msg) }
	}

	// The floor, on Allow: galopin's own state is never touched.
	s := r.session("floor", "")
	r.cur = s
	r.setMode(s, "allow")
	c, res := denyRun(t, r, s, "write", map[string]any{"path": filepath.Join(r.stateDir, "policy.json"), "content": "x"}, nil)
	wantRefusal(t, "floor on Allow", c, res, "Refused by this machine's policy", decide.FloorReason, "Continue without this action")
	if _, err := os.Stat(filepath.Join(r.stateDir, "policy.json")); err != nil {
		t.Errorf("the refused write replaced galopin's own policy file: %v", err)
	}

	// A Secret class the owner denied (--deny secrets): a .env read is refused.
	s = r.session("deny-secrets", "")
	r.cur = s
	r.setMode(s, "allow")
	if err := os.WriteFile(filepath.Join(r.work, ".env"), []byte("TOKEN=abc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	c, res = denyRun(t, r, s, "read", map[string]any{"path": filepath.Join(r.work, ".env")}, nil)
	wantRefusal(t, "--deny secrets on Allow", c, res, "Refused by this machine's policy", "--deny secrets", "Continue without this action")
	if strings.Contains(res, "TOKEN=abc") {
		t.Errorf("a refused .env read still gave the model the file: %q", res)
	}

	// Plan: edits are switched off, the model is told why and carries on.
	s = r.session("plan", "")
	r.cur = s
	r.setMode(s, "deny")
	c, res = denyRun(t, r, s, "write", write("plan.txt"), nil)
	wantRefusal(t, "Plan", c, res, "Refused by this machine's policy", "Plan", "Continue without this action")
	if r.exists("plan.txt") {
		t.Error("Plan let a write through")
	}

	// The person's Deny on an Ask card: no message, then their own words.
	s = r.session("user-deny", "")
	r.cur = s
	c, res = denyRun(t, r, s, "write", write("user.txt"), reject(""))
	wantRefusal(t, "user Deny", c, res, "The user declined this action", "Continue without this action")
	c, res = denyRun(t, r, s, "write", write("user2.txt"), reject("use notes.md instead"))
	wantRefusal(t, "user Deny with feedback", c, res, "The user declined this action", "use notes.md instead", "Continue without this action")
	if r.exists("user.txt") || r.exists("user2.txt") {
		t.Error("a denied write ran")
	}

	// The backend never sends a bare rejection, whoever calls it.
	s = r.session("bare", "")
	r.cur = s
	c, res = denyRun(t, r, s, "write", write("bare.txt"), func(ask *backend.PermissionRequest) {
		if err := r.oc.ReplyPermission(r.ctx, r.work, s.ID, ask.ID, backend.DecisionReject, ""); err != nil {
			t.Fatal(err)
		}
	})
	wantRefusal(t, "bare reject at the backend", c, res, "The user declined this action", "Continue without this action")

	// galopin's own tools: a refusal is a tool result, never an abort. Plan
	// refuses a spawn.
	s = r.session("own-tool", "")
	r.cur = s
	r.setMode(s, "deny")
	c, res = denyRun(t, r, s, "session_spawn", map[string]any{"title": "child", "prompt": "x", "mode": "inherit"}, nil)
	wantRefusal(t, "own tool refusal", c, res, "refused")
}

// rejectWith answers a card with Deny through the real permission.reply op, with
// the person's words when there are any.
func (r *permRig) rejectWith(s backend.Session, id, message string) {
	r.t.Helper()
	args := map[string]any{"sessionId": s.ID, "requestId": id, "decision": "reject"}
	if message != "" {
		args["message"] = message
	}
	raw, _ := json.Marshal(args)
	if _, operr := r.mc.Handle(r.ctx, "permission.reply", raw); operr != nil {
		r.t.Fatalf("permission.reply reject: %+v", operr)
	}
	time.Sleep(0)
}
