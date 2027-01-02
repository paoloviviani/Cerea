package acp

import (
	"path/filepath"
	"sync"
	"testing"

	"galopin/internal/permrules"
)

// A step the person chooses while the agent's own plan mode is being followed
// comes wholly before or after it, on the way in and on the way out: it stands,
// and nothing is left to put back over it.
func TestPlanChosenWhileFollowing(t *testing.T) {
	b := New(Config{HoldPlan: true, PlanPath: filepath.Join(t.TempDir(), "plans.json"), Logf: t.Logf})
	st := &sessionState{id: "s"}
	b.reg.sessions[st.id] = st
	choose := func(mode permrules.Action) {
		if err := b.chooseStep(st.id, func(s permrules.Selector) permrules.Selector { s.Mode = mode; return s }); err != nil {
			t.Error(err)
		}
	}
	for i := range 2000 {
		// in: the person picks Plan as the agent enters it; out: they pick Ask as
		// an approved plan is left and Allow would come back
		prev, now, before, chosen := "default", planMode, permrules.Ask, permrules.Deny
		if i%2 == 1 {
			prev, now, before, chosen = planMode, "default", permrules.Allow, permrules.Ask
		}
		choose(before)
		if i%2 == 1 {
			b.followPlan(st, "default", planMode)
			st.mu.Lock()
			st.planApproved = true
			st.mu.Unlock()
		}
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			b.followPlan(st, prev, now)
		}()
		go func() {
			defer wg.Done()
			choose(chosen)
		}()
		wg.Wait()
		st.mu.Lock()
		left := st.planBefore
		st.mu.Unlock()
		if got := b.sels.get(st.id).Effective(); got != chosen || left != nil {
			t.Fatalf("round %d: step %q, chosen %q, to put back %+v", i, got, chosen, left)
		}
	}
}
