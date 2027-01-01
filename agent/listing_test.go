package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
)

// A delegate on an agent that cannot be listed just now is not forgotten.
func TestPartialListingPrunesNothing(t *testing.T) {
	r, other := twoAgentRig(t)
	if _, err := spawnElsewhere(r); err != nil {
		t.Fatal(err)
	}
	id, _ := theChild(t, other)
	at := r.mc.agentTools
	known := func() bool {
		at.reports.mu.Lock()
		defer at.reports.mu.Unlock()
		return at.reports.Delegates[id] != nil
	}
	if !known() {
		t.Fatal("the child is no delegate")
	}
	other.mu.Lock()
	other.failList = true
	other.mu.Unlock()
	at.recover(context.Background())
	if !known() {
		t.Error("recover forgot a delegate of an agent that did not list")
	}
	out, err := r.call("caller", "session_list", map[string]any{})
	if err != nil || !strings.Contains(out, "could not be listed") {
		t.Errorf("session_list does not say an agent is missing (%v): %s", err, out)
	}
}

// A new agent's sessions are the machine's before it counts as ready.
func TestAgentIsNotReadyBeforeItIsAttached(t *testing.T) {
	h, _ := fakeHost(t, engineOpencode, []string{engineOpencode, engineVibe}, nil)
	first := h.boot(context.Background())
	mc := newTestMachine(t, first)
	mc.agents = h
	w, _ := mc.workspaces.Create("ws", t.TempDir(), nil)
	h.attach = mc.attach
	mc.attaching.Lock() // the attach cannot finish
	wg := h.startRest(context.Background())
	time.Sleep(100 * time.Millisecond)
	list := handle(t, mc, "session.list", `{"workspaceId":"`+w.ID+`"}`).(map[string]any)
	if list["complete"] != false {
		t.Errorf("listing with an agent not attached yet: complete = %v", list["complete"])
	}
	if got := mc.hello(mc.pol).Backends; len(got) != 1 {
		t.Errorf("hello names %d agents before the second is attached", len(got))
	}
	mc.attaching.Unlock()
	wg.Wait()
	list = handle(t, mc, "session.list", `{"workspaceId":"`+w.ID+`"}`).(map[string]any)
	if list["complete"] == false || len(list["sessions"].([]backend.Session)) != 2 {
		t.Errorf("after the attach: %v", list)
	}
}

func TestAgentGoneMakesListingsIncompleteForAWeek(t *testing.T) {
	h, _ := fakeHost(t, engineOpencode, []string{engineOpencode}, nil)
	now := time.Now()
	h.now = func() time.Time { return now }
	h.file.Ran = []string{engineOpencode, engineGoose}
	h.boot(context.Background())
	h.startRest(context.Background()).Wait()
	if !h.missing() {
		t.Error("an agent that ran here and is not found: the listing is not whole")
	}
	now = now.Add(agentsForgetAfter - time.Hour)
	h.startRest(context.Background()).Wait()
	if !h.missing() {
		t.Error("forgotten too early")
	}
	now = now.Add(2 * time.Hour)
	h.startRest(context.Background()).Wait()
	if h.missing() || slices.Contains(h.file.Ran, engineGoose) {
		t.Errorf("still counted after a week: %+v", h.file)
	}
}

type hungList struct{ *agentFake }

func (hungList) ListSessions(context.Context, string) ([]backend.Session, error) {
	select {} // deaf to its context too
}

// One hung agent costs one deadline, not the others' sessions or one wait per folder.
func TestAHungAgentDoesNotCostTheOthers(t *testing.T) {
	saved := agentListTimeout
	agentListTimeout = 200 * time.Millisecond
	t.Cleanup(func() { agentListTimeout = saved })
	oc := fakeAgent(engineOpencode)
	mc := newTestMachine(t, oc)
	mc.engines = enginesOf(oc, hungList{fakeAgent(engineVibe)})
	for range 5 {
		if _, err := mc.workspaces.Create("ws", t.TempDir(), nil); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	res, operr := mc.Handle(context.Background(), "session.list", json.RawMessage(`{}`))
	if operr != nil {
		t.Fatal(operr)
	}
	if took := time.Since(start); took > 800*time.Millisecond {
		t.Errorf("took %s", took)
	}
	list := res.(map[string]any)
	if list["complete"] != false || len(list["sessions"].([]backend.Session)) == 0 {
		t.Errorf("list = %v", list)
	}
}
