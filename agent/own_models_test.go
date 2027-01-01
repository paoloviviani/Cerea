package main

// The administrator's switch and an agent's setup (ADR 0180).

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/policy"
)

// paired is a policy of a computer paired with "Force Pystino models" off, with
// Cerea's word as given (nil: none).
func paired(t *testing.T, word *bool) policy.Policy {
	t.Helper()
	own := true
	pol := policy.Default()
	pol.AllowEngineProviders = &own
	pol.Cerea = policy.LoadOwnModelsGate(filepath.Join(t.TempDir(), ownModelsFileName))
	if _, err := pol.Cerea.Set(word); err != nil {
		t.Fatal(err)
	}
	return pol
}

var (
	wordYes = true
	wordNo  = false
)

func TestCereasWordOnlyTakesModelsAway(t *testing.T) {
	path := filepath.Join(t.TempDir(), ownModelsFileName)
	pol := paired(t, nil)
	pol.Cerea = policy.LoadOwnModelsGate(path)
	if !pol.OwnProviders() || !pol.OutsideModelsAllowed() {
		t.Fatal("an older Cerea changes nothing")
	}
	if changed, err := pol.Cerea.Set(&wordNo); err != nil || !changed {
		t.Fatalf("set = %v, %v", changed, err)
	}
	if pol.OwnProviders() || pol.OutsideModelsAllowed() || !pol.OwnPaired() {
		t.Error("the pairing's choice is kept and not in force")
	}
	// Remembered for the next start, before the link is up.
	again := pol
	again.Cerea = policy.LoadOwnModelsGate(path)
	if again.OwnProviders() || !again.Cerea.Known() {
		t.Error("the last word was not remembered")
	}
	// A computer paired with Pystino's models is not opened by a yes.
	forced := policy.Default()
	forced.Cerea = policy.LoadOwnModelsGate(filepath.Join(t.TempDir(), ownModelsFileName))
	if _, err := forced.Cerea.Set(&wordYes); err != nil {
		t.Fatal(err)
	}
	if forced.OwnProviders() || forced.OutsideModelsAllowed() {
		t.Error("Cerea loosened the pairing")
	}
	h := buildHelloBase(pol)
	if !h.Policy.OwnModelsPaired || h.Policy.AllowFreeModels {
		t.Errorf("hello: paired %v, effective %v", h.Policy.OwnModelsPaired, h.Policy.AllowFreeModels)
	}
	// The option before "Force Pystino models" is held back, and told, the same way.
	older := policy.Default()
	older.AllowFreeModels, older.Cerea = true, pol.Cerea
	if h := buildHelloBase(older); !h.Policy.OwnModelsPaired || h.Policy.AllowFreeModels {
		t.Errorf("hello of an older pairing: %+v", h.Policy)
	}
}

// A turn on a model of the user's own is refused the moment the word is no.
func TestTurnsOutsidePystinoAreRefusedAtOnce(t *testing.T) {
	back := &modelFake{session: backend.Session{ID: "s", ModelID: "anthropic/claude"}}
	mc := &machine{pol: paired(t, &wordYes), engines: enginesOf(back)}
	if err := mc.send(context.Background(), back, "/w", "s", backend.Prompt{Text: "hi"}); err != nil {
		t.Fatalf("allowed: %v", err)
	}
	if _, err := mc.pol.Cerea.Set(&wordNo); err != nil {
		t.Fatal(err)
	}
	err := mc.send(context.Background(), back, "/w", "s", backend.Prompt{Text: "hi"})
	if oe := backendErr(err); err == nil || oe.Code != "forbidden" || oe.Message != refusedModel {
		t.Fatalf("send = %v", err)
	}
	back.session.ModelID = "pystino/qwen"
	if err := mc.send(context.Background(), back, "/w", "s", backend.Prompt{Text: "hi"}); err != nil {
		t.Fatalf("a Pystino model: %v", err)
	}
	if back.prompts != 2 {
		t.Errorf("%d prompts reached the agent", back.prompts)
	}
	// An agent still on the user's own setup takes nothing.
	h := newAgentHost(t.TempDir(), engineOpencode)
	h.status[engineGoose] = &agentStatus{state: agentReady, setup: setupOwn, back: back}
	mc.agents = h
	if err := mc.send(context.Background(), back, "/w", "s", backend.Prompt{Text: "hi"}); err == nil || err.Error() != refusedOwnSetup {
		t.Fatalf("own setup: %v", err)
	}
}

type modelFake struct {
	agentFake
	session backend.Session
	prompts int
}

func (f *modelFake) ID() string { return "fake" }
func (f *modelFake) GetSession(context.Context, string, string) (backend.Session, error) {
	return f.session, nil
}
func (f *modelFake) Prompt(context.Context, string, string, backend.Prompt) error {
	f.prompts++
	return nil
}

// ownHost is a fake host on which every agent found has a user's own install.
func ownHost(t *testing.T, engine string, found []string, allowed, known *bool) (*agentHost, map[string]*agentFake, map[string]bool) {
	t.Helper()
	h, backs := fakeHost(t, engine, found, nil)
	own := map[string]bool{}
	h.findOwn = func(e string) (agentFound, bool) {
		return agentFound{engine: e, cmd: []string{"my-" + e}, own: true}, true
	}
	h.ownAllowed = func() bool { return *allowed }
	h.ownKnown = func() bool { return *known }
	start := h.start
	h.start = func(ctx context.Context, f agentFound) (runningBackend, string, string, error) {
		b, v, d, err := start(ctx, f)
		h.mu.Lock()
		own[f.engine] = f.userSetup
		h.mu.Unlock()
		return b, v, d, err
	}
	return h, backs, own
}

func setups(h *agentHost) map[string]string {
	out := map[string]string{}
	for _, a := range h.list(engineOpencode) {
		out[a.Engine] = a.Setup
	}
	return out
}

func TestAnAgentsSetupByDefault(t *testing.T) {
	allowed, known := true, true
	all := []string{engineOpencode, engineVibe, engineGoose}
	h, _, own := ownHost(t, engineOpencode, all, &allowed, &known)
	h.file.Ran = []string{engineVibe} // ran here before there was a choice
	h.boot(context.Background())
	h.startRest(context.Background()).Wait()
	got := setups(h)
	if got[engineOpencode] != setupCerea || got[engineVibe] != setupCerea || got[engineGoose] != setupOwn || !own[engineGoose] || own[engineVibe] {
		t.Errorf("setups = %v, started own %v", got, own)
	}
	// Off: everything runs on Cerea's settings, and the choice is kept.
	allowed = false
	h.restartAll(context.Background(), true)
	h.starting.Wait()
	if got := setups(h); got[engineGoose] != setupCerea || own[engineGoose] {
		t.Errorf("off: setups = %v", got)
	}
	if h.file.Setup[engineGoose] != setupOwn {
		t.Errorf("the recorded choice is %q", h.file.Setup[engineGoose])
	}
	allowed = true
	h.restartAll(context.Background(), true)
	h.starting.Wait()
	if got := setups(h); got[engineGoose] != setupOwn {
		t.Errorf("on again: setups = %v", got)
	}
}

// Found before Cerea has said anything, an agent waits for the word.
func TestAnAgentFoundBeforeCereasWordWaitsForIt(t *testing.T) {
	for _, word := range []bool{true, false} {
		allowed, known := true, false
		h, _, own := ownHost(t, engineOpencode, []string{engineOpencode, engineGoose}, &allowed, &known)
		h.boot(context.Background())
		h.startRest(context.Background()).Wait()
		if setups(h)[engineGoose] != setupCerea || own[engineGoose] {
			t.Fatal("own before Cerea said so")
		}
		allowed, known = word, true
		h.decidePending(context.Background())
		h.starting.Wait()
		want := map[bool]string{true: setupOwn, false: setupCerea}[word]
		if got := setups(h)[engineGoose]; got != want || h.file.Setup[engineGoose] != want {
			t.Errorf("word %v: setup %q, recorded %q", word, got, h.file.Setup[engineGoose])
		}
	}
}

// A restart for a loosened switch waits for the turn; a tightened one does not.
func TestAgentsRestartWhenIdleOrAtOnce(t *testing.T) {
	h, _ := fakeHost(t, engineOpencode, []string{engineOpencode}, nil)
	h.boot(context.Background())
	busy, retired := true, 0
	h.busy = func(backend.Backend) bool { return busy }
	h.retire = func(context.Context, backend.Backend) { retired++ }
	first := h.status[engineOpencode].back.(*agentFake)
	h.restartAll(context.Background(), false)
	h.starting.Wait()
	if first.stopped {
		t.Fatal("stopped while busy")
	}
	busy = false
	h.restartDue(context.Background())
	h.starting.Wait()
	second := h.status[engineOpencode].back.(*agentFake)
	if !first.stopped || second == first || retired != 1 || h.status[engineOpencode].state != agentReady {
		t.Fatalf("not restarted when idle: %+v", h.status[engineOpencode])
	}
	busy = true
	h.restartAll(context.Background(), true)
	h.starting.Wait()
	if !second.stopped {
		t.Fatal("a busy agent was not restarted at once")
	}
}

func TestOpAgentsSetSetup(t *testing.T) {
	allowed, known := true, true
	h, backs, _ := ownHost(t, engineOpencode, []string{engineOpencode}, &allowed, &known)
	h.boot(context.Background())
	back := backs[engineOpencode]
	mc := newTestMachine(t, back)
	mc.agents = h
	set := func(engine, setup string) (agentsAnswer, string) {
		raw, _ := json.Marshal(map[string]string{"engine": engine, "setup": setup})
		res, operr := mc.opAgentsSetSetup(raw)
		if operr != nil {
			return agentsAnswer{}, operr.Code
		}
		return res.(agentsAnswer), ""
	}
	if a := mc.agentsAnswer().Agents[0]; !a.CanChangeSetup || a.Setup != setupCerea {
		t.Fatalf("list = %+v", a)
	}
	for _, bad := range [][2]string{{engineOpencode, "mine"}, {engineVibe, setupOwn}} {
		if _, code := set(bad[0], bad[1]); code != "invalid" {
			t.Errorf("%v: %q", bad, code)
		}
	}
	allowed = false
	if _, code := set(engineOpencode, setupOwn); code != "invalid" {
		t.Errorf("not allowed: %q", code)
	}
	allowed = true
	res, code := set(engineOpencode, setupOwn)
	if code != "" || res.Agents[0].State != agentStarting || res.then == nil {
		t.Fatalf("set = %+v %q", res, code)
	}
	res.then()
	h.starting.Wait()
	deadline := time.Now().Add(time.Second)
	for h.list(engineOpencode)[0].State != agentReady && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if a := h.list(engineOpencode)[0]; a.Setup != setupOwn || a.State != agentReady || !back.stopped {
		t.Fatalf("after = %+v", a)
	}
}

// No event is needed: what an agent was started with is compared with what
// holds, so a change made while it was starting or not offered is not missed.
func TestAgentsStartedOnWhatNoLongerHoldsAreRestarted(t *testing.T) {
	ctx := context.Background()
	allowed, known := true, true
	h, _, own := ownHost(t, engineOpencode, []string{engineOpencode, engineGoose}, &allowed, &known)
	h.outside = func() bool { return allowed }
	h.boot(ctx)

	// The switch turns off between candidate and claim.
	f, ok := h.candidate(engineGoose)
	if !ok || !f.userSetup {
		t.Fatalf("candidate = %+v, %v", f, ok)
	}
	allowed = false
	h.restartAll(ctx, true)
	h.starting.Wait()
	if !h.claim(f) || h.run(ctx, f) == nil {
		t.Fatal("not started")
	}
	h.ready(engineGoose)
	h.starting.Done()
	h.busy = func(backend.Backend) bool { return true }
	h.restartDue(ctx)
	h.starting.Wait()
	if setups(h)[engineGoose] != setupCerea || own[engineGoose] {
		t.Fatalf("still on the user's own setup: %v", setups(h))
	}

	// One that kept dying missed the switch turning on, and catches up when idle.
	back := h.status[engineGoose].back.(*agentFake)
	back.unstable = true
	h.checkHealth()
	allowed = true
	h.restartAll(ctx, false)
	h.starting.Wait()
	back.unstable = false
	h.checkHealth()
	h.restartDue(ctx)
	h.starting.Wait()
	if back.stopped {
		t.Fatal("restarted mid-turn for something gained")
	}
	h.busy = func(backend.Backend) bool { return false }
	h.restartDue(ctx)
	h.starting.Wait()
	if !back.stopped || setups(h)[engineGoose] != setupOwn {
		t.Fatalf("not restarted on what holds now: %v", setups(h))
	}
	// Nothing changed: nothing restarts.
	again := h.status[engineGoose].back.(*agentFake)
	h.restartDue(ctx)
	h.starting.Wait()
	if again.stopped {
		t.Fatal("restarted for nothing")
	}
}
