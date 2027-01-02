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
// The step is read and changed in one update: one the person chooses meanwhile
// comes wholly before or after.
func (b *Backend) followPlan(st *sessionState, prev, now string) {
	if !b.cfg.HoldPlan || prev == now || (prev != planMode && now != planMode) {
		return
	}
	changed := false
	var step permrules.Action
	err := b.sels.update(st.id, func(s permrules.Selector) permrules.Selector {
		st.mu.Lock()
		defer st.mu.Unlock()
		before, approved := st.planBefore, st.planApproved
		st.planApproved = false
		switch {
		case now == planMode && s.Effective() != permrules.Deny:
			// a session the person put on Plan remembers nothing, and stays there
			was := s
			st.planBefore = &was
			s.Mode, s.Auto, s.AutoClasses = permrules.Deny, false, nil
			changed = true
		case now != planMode && before != nil:
			st.planBefore = nil
			if approved && s.Effective() == permrules.Deny {
				s.Mode, s.Auto, s.AutoClasses = before.Mode, before.Auto, askEvery(before.AutoClasses)
				changed = true
			}
		}
		step = s.Effective()
		return s
	})
	if err != nil {
		b.cfg.Logf("acp: following the agent's plan mode: %v", err)
		return
	}
	b.sels.mu.Lock()
	fn := b.followed
	b.sels.mu.Unlock()
	if changed && fn != nil {
		fn(st.id, step)
	}
}

// askEvery is an Auto map with every class asking. The one remembered may have
// been tightened while it was held; Cerea sends the current one again before the
// next message.
func askEvery(classes map[string]string) map[string]string {
	if classes == nil {
		return nil
	}
	out := make(map[string]string, len(classes))
	for class := range classes {
		out[class] = "ask"
	}
	return out
}

// chooseStep is a change of step the person makes: it also drops the one to put back.
func (b *Backend) chooseStep(sessionID string, f func(permrules.Selector) permrules.Selector) error {
	return b.sels.update(sessionID, func(s permrules.Selector) permrules.Selector {
		if st, ok := b.reg.get(sessionID); ok {
			st.mu.Lock()
			st.planBefore, st.planApproved = nil, false
			st.mu.Unlock()
		}
		return f(s)
	})
}

// unattendedRefusal refuses the agent's own plan mode in a session another one
// started: nobody may be there to approve leaving it.
func (b *Backend) unattendedRefusal(st *sessionState, toolCall map[string]any) string {
	if !b.cfg.HoldPlan || askedTool(toolCall) != "EnterPlanMode" {
		return ""
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.spawnedBy == nil {
		return ""
	}
	return "plan mode is not available in a session another session started"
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
