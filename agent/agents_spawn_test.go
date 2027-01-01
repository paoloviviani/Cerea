package main

// Spawning across agents (ADR 0180): a profile names the agent, and the child is
// never looser than its spawner.

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/permrules"
	"galopin/internal/policy"
)

// otherAgent is a second agent beside the rig's: goose-like, with a safe mode of
// its own and no plan mode.
type otherAgent struct{ *coordBackend }

func (otherAgent) ID() string       { return "acp:goose" }
func (otherAgent) SafeMode() string { return "approve" }
func (otherAgent) Stop() error      { return nil }
func (otherAgent) LacksMode(_ context.Context, _, _, mode string) (bool, error) {
	return mode == "plan" || mode == "build", nil
}
func (otherAgent) Subscribe(context.Context) (<-chan backend.BackendEvent, error) {
	return make(chan backend.BackendEvent), nil
}

type stoppable struct{ *coordBackend }

func (stoppable) Stop() error { return nil }

func twoAgentRig(t *testing.T) (*coordRig, *coordBackend) {
	t.Helper()
	r := newCoordRig(t, nil)
	other := &coordBackend{
		sessions: map[string]backend.Session{}, dirs: map[string]string{},
		transcripts: map[string][]backend.TranscriptEntry{}, sel: map[string]permrules.Selector{},
		models: []backend.Model{{ID: "pystino/other", ProviderID: policy.GatewayProviderID}},
		modes:  []backend.Mode{{ID: "approve"}, {ID: "chatty"}},
	}
	host := newAgentHost(t.TempDir(), engineOpencode)
	host.adopt(engineOpencode, stoppable{r.cb})
	host.adopt(engineGoose, otherAgent{other})
	r.mc.agents = host
	// The rig's default is the coord backend itself, as the host knows it.
	r.mc.engines = enginesOf(stoppable{r.cb}, otherAgent{other})
	other.layers = r.mc.live.Layers
	r.mc.wireTools(otherAgent{other})
	body := `{"default":null,"profiles":{"elsewhere":{"model":"pystino/other","engine":"goose"}}}`
	if err := os.WriteFile(filepath.Join(r.mc.agentTools.stateDir, profilesFileName), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return r, other
}

func (r *coordRig) setMode(id, mode string) {
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	s := r.cb.sessions[id]
	s.ModeID = mode
	r.cb.sessions[id] = s
}

func spawnElsewhere(r *coordRig) (string, error) {
	r.t.Helper()
	return r.call("caller", "session_spawn", map[string]any{"title": "Fix", "prompt": "fix it", "profile": "elsewhere"})
}

func theChild(t *testing.T, other *coordBackend) (string, permrules.Selector) {
	t.Helper()
	other.mu.Lock()
	defer other.mu.Unlock()
	if len(other.sessions) != 1 {
		t.Fatalf("the other agent holds %d sessions, want 1", len(other.sessions))
	}
	for id := range other.sessions {
		return id, other.sel[id]
	}
	return "", permrules.Selector{}
}

func TestSpawnWithAProfileRunsOnItsAgent(t *testing.T) {
	r, other := twoAgentRig(t)
	out, err := spawnElsewhere(r)
	if err != nil {
		t.Fatal(err)
	}
	id, sel := theChild(t, other)
	if sel.Effective() != permrules.Ask || sel.Auto {
		t.Errorf("child selector = %+v, want plain Ask", sel)
	}
	if len(other.created) != 1 || other.created[0].ModelID != "pystino/other" || other.created[0].ModeID != "" {
		t.Errorf("created = %+v", other.created)
	}
	if len(other.prompts) != 1 || other.prompts[0].session != id || len(r.cb.prompts) != 0 {
		t.Errorf("prompts: other %v, spawner's agent %v", other.prompts, r.cb.prompts)
	}
	if !strings.Contains(out, `"agent":"goose"`) {
		t.Errorf("result = %s", out)
	}
}

func TestSpawnWithoutAProfileStaysOnTheSpawnersAgent(t *testing.T) {
	r, other := twoAgentRig(t)
	r.spawn(map[string]any{})
	if len(other.created) != 0 || len(r.cb.created) != 1 {
		t.Errorf("created: other %d, spawner's %d", len(other.created), len(r.cb.created))
	}
}

func TestAChildOnAnotherAgentTakesTheSpawnersWord(t *testing.T) {
	exception := permrules.Exception{ID: "e1", Permission: "bash", Patterns: []string{"git status"}}
	for name, c := range map[string]struct {
		spawner permrules.Selector
		word    permrules.Action
		auto    bool
	}{
		"allow": {spawner: permrules.Selector{Mode: permrules.Allow}, word: permrules.Allow},
		"auto":  {spawner: permrules.Selector{Mode: permrules.Ask, Auto: true, AutoClasses: map[string]string{"agents": "run", "edit": "run"}}, word: permrules.Ask, auto: true},
		"ask":   {spawner: permrules.Selector{Mode: permrules.Ask, Exceptions: []permrules.Exception{exception}}, word: permrules.Ask},
	} {
		t.Run(name, func(t *testing.T) {
			r, other := twoAgentRig(t)
			r.cb.sel["caller"] = c.spawner
			if _, err := spawnElsewhere(r); err != nil {
				t.Fatal(err)
			}
			_, sel := theChild(t, other)
			if sel.Effective() != c.word || sel.Auto != c.auto || len(sel.AutoClasses) != len(c.spawner.AutoClasses) || len(sel.Exceptions) != len(c.spawner.Exceptions) {
				t.Errorf("child = %+v, spawner %+v", sel, c.spawner)
			}
		})
	}
}

func TestAPlanSpawnerMakesAPlanChildOnAnotherAgent(t *testing.T) {
	for _, mode := range []string{"", "chatty"} {
		r, other := twoAgentRig(t)
		r.setMode("caller", "plan")
		r.cb.sel["caller"] = permrules.Selector{Mode: permrules.Allow}
		if _, err := r.call("caller", "session_spawn", map[string]any{"title": "Fix", "prompt": "fix it", "profile": "elsewhere", "mode": mode}); err != nil {
			t.Fatal(err)
		}
		if _, sel := theChild(t, other); sel.Effective() != permrules.Deny || sel.Auto {
			t.Errorf("mode %q: child = %+v, want Plan", mode, sel)
		}
	}
}

func TestNoSessionOnAnotherAgentWhenItCouldBeLooser(t *testing.T) {
	for name, arrange := range map[string]func(*coordRig, *coordBackend){
		"the spawner is on Plan": func(r *coordRig, _ *coordBackend) {
			r.cb.sel["caller"] = permrules.Selector{Mode: permrules.Deny}
		},
		"the spawner is in a mode the other agent has no equal of": func(r *coordRig, _ *coordBackend) {
			r.setMode("caller", "reviewer")
		},
		"an exception cannot be copied": func(r *coordRig, other *coordBackend) {
			other.failAddException = true
			r.cb.sel["caller"] = permrules.Selector{Exceptions: []permrules.Exception{{ID: "e1", Permission: "bash"}}}
		},
		"the profile's agent is not running": func(r *coordRig, _ *coordBackend) {
			r.mc.engines = enginesOf(stoppable{r.cb})
		},
	} {
		t.Run(name, func(t *testing.T) {
			r, other := twoAgentRig(t)
			arrange(r, other)
			if _, err := spawnElsewhere(r); err == nil {
				t.Fatal("the spawn went through")
			}
			if len(other.sessions) != 0 || len(other.prompts) != 0 || len(r.cb.created) != 0 {
				t.Errorf("sessions left: %v, prompts %v, spawner's agent %v", other.sessions, other.prompts, r.cb.created)
			}
		})
	}
}

func TestProfilesSetChecksTheModelOfTheProfilesAgent(t *testing.T) {
	r, _ := twoAgentRig(t)
	r.cb.models = []backend.Model{{ID: "pystino/mine", ProviderID: policy.GatewayProviderID}}
	set := func(args string) string {
		_, operr := r.mc.Handle(context.Background(), "profiles.set", json.RawMessage(args))
		if operr != nil {
			return operr.Message
		}
		return ""
	}
	if msg := set(`{"default":null,"profiles":{"a":{"model":"pystino/other","engine":"goose"},"b":{"model":"pystino/mine"}}}`); msg != "" {
		t.Fatalf("valid set refused: %s", msg)
	}
	if msg := set(`{"default":null,"profiles":{"c":{"model":"pystino/mine","engine":"goose"}}}`); !strings.Contains(msg, "not offered") {
		t.Errorf("a model of another agent: %q", msg)
	}
	if msg := set(`{"default":null,"profiles":{"c":{"model":"pystino/other","engine":"vibe"}}}`); !strings.Contains(msg, "not running") {
		t.Errorf("an agent that is not there: %q", msg)
	}
	res := handle(t, r.mc, "profiles.list", `{}`).(map[string]any)
	if got := res["profiles"].(map[string]delegateProfile)["a"].Engine; got != "goose" {
		t.Errorf("stored engine = %q", got)
	}
	// An agent that is down does not stop the other profiles being edited.
	r.mc.engines = enginesOf(stoppable{r.cb})
	if msg := set(`{"default":"b","profiles":{"a":{"model":"pystino/other","engine":"goose"},"b":{"model":"pystino/mine"}}}`); msg != "" {
		t.Errorf("an unchanged profile of an agent that is down: %s", msg)
	}
}

// A profile from before there were several agents is the pairing's, whatever
// becomes the default.
func TestProfilesWithoutAnEngineAreThePairings(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, profilesFileName)
	writeFile(t, path, `{"default":"old","later":1,"profiles":{"old":{"model":"m"},"named":{"model":"n","engine":"vibe"}}}`)
	if err := pinProfileEngines(dir, engineOpencode); err != nil {
		t.Fatal(err)
	}
	set, err := loadProfiles(dir)
	if err != nil {
		t.Fatal(err)
	}
	if set.Profiles["old"].Engine != engineOpencode || set.Profiles["named"].Engine != engineVibe || set.Default == nil {
		t.Errorf("after the pin: %+v", set)
	}
	if !strings.Contains(readFile(t, path), `"later"`) {
		t.Error("a field galopin does not know was dropped")
	}
	writeFile(t, path, "not json")
	if err := pinProfileEngines(dir, engineOpencode); err == nil || readFile(t, path) != "not json" {
		t.Errorf("an unreadable file must be left alone: %v", err)
	}
}

func TestProfilesSetWithoutAnEngine(t *testing.T) {
	r, _ := twoAgentRig(t)
	r.mc.agents.discovering = true
	r.cb.models = []backend.Model{{ID: "pystino/mine", ProviderID: policy.GatewayProviderID}}
	set := func(body string) profileSet {
		t.Helper()
		if _, operr := r.mc.Handle(context.Background(), "profiles.set", json.RawMessage(body)); operr != nil {
			t.Fatal(operr)
		}
		s, err := loadProfiles(r.mc.agentTools.stateDir)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	def := r.mc.engineOf(r.mc.defaultBack())
	if got := set(`{"default":null,"profiles":{"a":{"model":"pystino/mine"}}}`).Profiles["a"].Engine; got == "" || got != def {
		t.Errorf("engine = %q, want the default %q", got, def)
	}
}
