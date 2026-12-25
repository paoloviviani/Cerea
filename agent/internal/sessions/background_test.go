package sessions

import (
	"context"
	"slices"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/policy"
)

func TestBackgroundCountsAndWhatCountsAsRunning(t *testing.T) {
	m := New(newFakeBackend(), policy.Default())
	ctx := context.Background()
	for _, s := range []backend.Session{{ID: "root"}, {ID: "kid", ParentID: "root"}, {ID: "grand", ParentID: "kid"}} {
		m.Track("/ws", s)
	}
	set := func(id string, running, persistent int) {
		m.ApplyBackendEvent(ctx, backend.BackendEvent{SessionID: id, Event: backend.Event{
			Kind: backend.EventBackground, Background: backend.BackgroundWork{Running: running, Persistent: persistent}}})
	}
	check := func(what string, running int, working bool) {
		t.Helper()
		one, all := m.ChildSummary("root"), m.ChildSummaries()["root"]
		if one == nil || all == nil || *one != *all || one.Running != running || one.Children != 1 {
			t.Errorf("%s: summaries = %+v / %+v, want running %d", what, one, all, running)
		}
		if got := m.Working("root"); got != working {
			t.Errorf("%s: Working = %v, want %v", what, got, working)
		}
	}
	check("nothing", 0, false)
	set("grand", 1, 0)
	check("a grandchild's command", 1, true)
	if !m.AnyBackground() {
		t.Error("AnyBackground = false")
	}
	set("grand", 0, 1)
	check("a persistent command", 0, false)
	if b := m.Background("grand"); b == nil || b.Persistent != 1 || m.AnyBackground() {
		t.Errorf("background = %+v", b)
	}
	set("root", 1, 0)
	check("its own command", 0, true)
	set("root", 0, 0)
	if b := m.Background("root"); b != nil {
		t.Errorf("background = %+v, want none", b)
	}
	if got := m.Descendants("root"); !slices.Equal(got, []string{"kid", "grand"}) {
		t.Errorf("descendants = %v", got)
	}
	// a cycle of edges ends
	m.mu.Lock()
	m.sessions["root"].parentID = "grand"
	m.mu.Unlock()
	set("grand", 1, 0)
	m.Working("root")
	m.ChildSummaries()
	m.Descendants("root")

	m.ForgetAsks("grand")
	if m.Background("grand") != nil {
		t.Error("a deleted session still has commands")
	}
}
