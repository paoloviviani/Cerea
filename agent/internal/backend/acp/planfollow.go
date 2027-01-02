package acp

// An agent whose plan mode does not hold by itself (Config.HoldPlan) can also
// enter it on its own: galopin then holds Plan with it, and puts the session's
// step back when the agent leaves after the person approved that.

import (
	"galopin/internal/backend"
	"galopin/internal/permrules"
)

const planMode = "plan"

// OnPlanFollowed sets what is told each time a session's step follows the agent
// in or out of its plan mode.
func (b *Backend) OnPlanFollowed(fn func(sessionID string, mode permrules.Action)) {
	b.sels.mu.Lock()
	defer b.sels.mu.Unlock()
	b.followed = fn
}

// followPlan is called for a mode the agent reports, prev being the one before.
func (b *Backend) followPlan(st *sessionState, prev, now string) {
	if !b.cfg.HoldPlan || prev == now || (prev != planMode && now != planMode) {
		return
	}
	sel := b.sels.get(st.id)
	st.mu.Lock()
	before, approved := st.planBefore, st.planApproved
	st.planApproved = false
	var set func(permrules.Selector) permrules.Selector
	switch {
	case now == planMode && sel.Effective() != permrules.Deny:
		// a session the person put on Plan remembers nothing, and stays there
		st.planBefore = &sel
		set = func(s permrules.Selector) permrules.Selector {
			s.Mode, s.Auto, s.AutoClasses = permrules.Deny, false, nil
			return s
		}
	case now != planMode && before != nil:
		st.planBefore = nil
		if approved && sel.Effective() == permrules.Deny {
			set = func(s permrules.Selector) permrules.Selector {
				s.Mode, s.Auto, s.AutoClasses = before.Mode, before.Auto, before.AutoClasses
				return s
			}
		}
	}
	st.mu.Unlock()
	if set == nil {
		return
	}
	if err := b.sels.update(st.id, set); err != nil {
		b.cfg.Logf("acp: following the agent's plan mode: %v", err)
	}
	b.sels.mu.Lock()
	fn := b.followed
	b.sels.mu.Unlock()
	if fn != nil {
		fn(st.id, b.sels.get(st.id).Effective())
	}
}

// forgetPlan drops the step to put back: the person has chosen one.
func (b *Backend) forgetPlan(sessionID string) {
	if st, ok := b.reg.get(sessionID); ok {
		st.mu.Lock()
		st.planBefore, st.planApproved = nil, false
		st.mu.Unlock()
	}
}

// PlanExit says req asks to leave a plan mode the agent entered by itself: the
// one change Plan leaves to the person.
func (b *Backend) PlanExit(req backend.PermissionRequest) bool {
	st, ok := b.reg.get(req.SessionID)
	if !ok {
		return false
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.planBefore != nil && st.pending[req.ID].planExit
}
