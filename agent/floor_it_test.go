package main

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/backend"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/permrules"
)

// The floor, against the real binary (ADR 0097): every agent, built-in or
// custom, asks galopin for every key, the read-only agents keep their denies,
// and a custom agent's own allow does not let it run unasked. If a release changes a built-in
// agent, this fails instead of loosening a machine.
func TestFloorEveryAgentAsksAndReadOnlyAgentsKeepTheirDenies(t *testing.T) {
	r := newPermRig(t, permRigOpts{
		file: map[string]any{"edit": "ask", "bash": "ask", "webfetch": "ask"},
		preStart: func(root string) {
			dir := filepath.Join(root, "config", "opencode", "agents")
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			md := "---\ndescription: a custom agent that allows bash natively\nmode: all\npermission:\n  bash: allow\n  edit: deny\n---\nYou are zed.\n"
			if err := os.WriteFile(filepath.Join(dir, "zed.md"), []byte(md), 0o644); err != nil {
				t.Fatal(err)
			}
		},
	})
	probes := []string{"read", "edit", "bash", "webfetch", "websearch", "codesearch", "glob", "grep", "list", "lsp", "skill", "task", "todowrite", "galopin_probe_tool", "external_directory"}
	for _, a := range []string{"build", "general"} {
		rules := r.agentRules(a)
		for _, k := range probes {
			got := permrules.Evaluate(rules, k, "src/a.go")
			if k == "todowrite" && a == "general" {
				continue // general's own deny is restated by task.ts at the child
			}
			if k == "task" && a != "build" {
				// a subagent never starts subagents of its own: the floor restates the deny
				if got != permrules.Deny {
					t.Errorf("agent %s key task = %s, want deny", a, got)
				}
				continue
			}
			if got != permrules.Ask {
				t.Errorf("agent %s key %s = %s, want ask (nothing runs without galopin)", a, k, got)
			}
		}
	}
	// The read-only agents keep their denies.
	plan := r.agentRules("plan")
	if got := permrules.Evaluate(plan, "edit", "src/a.go"); got != permrules.Deny {
		t.Errorf("plan edit src/a.go = %s, want deny", got)
	}
	if got := permrules.Evaluate(plan, "edit", filepath.Join(r.root, "home", ".opencode", "plan", "x.md")); got != permrules.Ask {
		t.Errorf("plan edit of its plan file = %s, want ask (galopin lets it through on Plan)", got)
	}
	// opencode 2's plan agent has no rule against starting `general`; the Plan
	// word (galopin's own decision) is what keeps a Plan session from delegating.
	explore := r.agentRules("explore")
	for k, want := range map[string]permrules.Action{
		"edit": permrules.Deny, "write": permrules.Deny, "galopin_probe_tool": permrules.Deny,
		"task": permrules.Deny, "bash": permrules.Ask, "read": permrules.Ask, "grep": permrules.Ask, "webfetch": permrules.Ask,
	} {
		if got := permrules.Evaluate(explore, k, "x"); got != want {
			t.Errorf("explore %s = %s, want %s", k, got, want)
		}
	}
	for _, a := range []string{"compaction", "title", "summary"} {
		if got := permrules.Evaluate(r.agentRules(a), "bash", "x"); got != permrules.Deny {
			t.Errorf("hidden agent %s bash = %s, want deny", a, got)
		}
	}
	if bs := r.oc.FloorBreaches(); len(bs) != 0 {
		t.Errorf("floor breaches: %v", bs)
	}
	// The custom agent: its own bash allow still asks, and its edit deny stands.
	z := r.session("zed", "zed")
	r.setMode(z, "ask")
	r.commandAsks(z, "zed.txt")
	r.setMode(z, "allow")
	ask, part, mark := r.try(z, "zed-edit.txt")
	if ask != nil || !refused(part) || r.exists("zed-edit.txt") {
		t.Errorf("zed write: ask=%v part=%+v, want its own deny", ask, part)
	}
	r.idle(z, mark)
}

// An "always" the user once answered, in the database now shared with them, is
// left where it is, and the same call still asks here.
func TestASavedApprovalIsKeptAndStillAsked(t *testing.T) {
	var cfg backendopencode.Config
	r := newPermRig(t, permRigOpts{file: map[string]any{"bash": "ask"}, saveConfig: &cfg})
	s := r.session("saved", "build")
	r.setMode(s, "ask")
	call := map[string]any{"command": "touch one", "description": "x"}
	ask, _, mark := r.tryCall(s, "bash", call)
	if ask == nil {
		t.Fatal("no ask")
	}
	// As the user's own terminal answers it.
	api := func(method, path, body string) string {
		req, _ := http.NewRequestWithContext(r.ctx, method, fmt.Sprintf("http://127.0.0.1:%d%s", r.port, path), strings.NewReader(body))
		req.SetBasicAuth("opencode", r.password)
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		out, _ := io.ReadAll(res.Body)
		if res.StatusCode >= 300 {
			t.Fatalf("%s %s: %s %s", method, path, res.Status, out)
		}
		return string(out)
	}
	api(http.MethodPost, "/api/session/"+s.ID+"/permission/"+ask.ID+"/reply", `{"decision":"always"}`)
	r.idle(s, mark)
	saved := "/api/permission/saved?location[directory]=" + url.QueryEscape(r.work)
	if !strings.Contains(api(http.MethodGet, saved, ""), "touch") {
		t.Fatalf("nothing was saved: %s", api(http.MethodGet, saved, ""))
	}
	again, _, mark := r.tryCall(s, "bash", call)
	if again == nil {
		t.Fatal("ran without asking on the saved approval")
	}
	r.reply(s, again.ID, "once")
	r.idle(s, mark)
	// A start of galopin's leaves it too.
	_ = r.oc.Stop()
	r.oc = backendopencode.New(cfg)
	if err := r.oc.Start(r.ctx); err != nil {
		t.Fatal(err)
	}
	if got := api(http.MethodGet, saved, ""); !strings.Contains(got, "touch") {
		t.Errorf("the user's approval is gone: %s", got)
	}
}

// On the user's own setup their rules decide, so a call they allow runs unasked;
// a session on Plan is still refused every change.
func TestOwnSetupPlanRefusesWhatTheUsersRulesAllow(t *testing.T) {
	r := newPermRig(t, permRigOpts{
		userSetup: true,
		file:      map[string]any{"edit": "allow", "bash": "allow"},
		config:    map[string]any{"model": "pystino/mock-model"},
	})
	s := r.session("own", "build")
	runs := func(name string) {
		t.Helper()
		ask, part, mark := r.try(s, name)
		if ask != nil || refused(part) || !r.exists(name) {
			t.Fatalf("%s: ask=%v part=%+v, want it run on the user's allow", name, ask, part)
		}
		r.idle(s, mark)
	}
	runs("before.txt")
	r.setMode(s, "deny")
	ask, part, mark := r.try(s, "plan.txt")
	if ask != nil || !refused(part) || r.exists("plan.txt") {
		t.Fatalf("write on Plan: ask=%v part=%+v, want it refused", ask, part)
	}
	r.idle(s, mark)
	ask, part, mark = r.tryCall(s, "bash", map[string]any{"command": "touch plan-sh.txt", "description": "x"})
	if ask != nil || !refused(part) || r.exists("plan-sh.txt") {
		t.Fatalf("command on Plan: ask=%v part=%+v, want it refused", ask, part)
	}
	r.idle(s, mark)
	r.setMode(s, "ask")
	runs("after.txt")
}

// The user's own rules allow commands, so their plan agent would run one: it is
// held as Plan, whatever word is set beside it.
func TestOwnSetupPlanAgentIsPlan(t *testing.T) {
	r := newPermRig(t, permRigOpts{
		userSetup: true,
		file:      map[string]any{"edit": "allow", "bash": "allow"},
		config:    map[string]any{"model": "pystino/mock-model"},
	})
	refusedHere := func(s backend.Session, name string) {
		t.Helper()
		ask, part, mark := r.tryCall(s, "bash", map[string]any{"command": "touch " + name, "description": "x"})
		if ask != nil || !refused(part) || r.exists(name) {
			t.Fatalf("%s: ask=%v part=%+v, want it refused", name, ask, part)
		}
		r.idle(s, mark)
	}
	created := r.session("created", "plan")
	r.setMode(created, "ask")
	refusedHere(created, "x")
	switched := r.session("switched", "build")
	r.setMode(switched, "allow")
	if _, operr := r.mc.Handle(r.ctx, "session.setMode", []byte(`{"sessionId":"`+switched.ID+`","modeId":"plan"}`)); operr != nil {
		t.Fatal(operr)
	}
	refusedHere(switched, "y")
}
