package main

// "plan" and "build" on an engine with no mode of that name (backend.OwnModes): the
// word is a matter of the permission mode. Plan is Deny, which galopin itself holds
// by refusing every change.

import (
	"context"
	"fmt"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// planSessionsFile is where an ACP engine's sessions on Plan are kept.
const planSessionsFile = "galopin-plan-sessions.json"

// holdsPlan says the session's engine has a plan mode that does not hold by
// itself, so Plan goes with it (Claude Code lets the person approve changes).
func (mc *machine) holdsPlan(sessionID string) bool {
	h, ok := mc.backFor(sessionID).(interface{ HoldsPlan() bool })
	return ok && h.HoldsPlan()
}

// selectorWord says mode is "plan" or "build" and the session's engine lacks it.
func (mc *machine) selectorWord(ctx context.Context, dir, sessionID, mode string) (bool, error) {
	own, ok := mc.backFor(sessionID).(backend.OwnModes)
	if !ok || (mode != "plan" && mode != "build") {
		return false, nil
	}
	return own.LacksMode(ctx, dir, sessionID, mode)
}

func (mc *machine) holdOnPlan(ctx context.Context, dir, sessionID string) error {
	rh, ok := mc.ruleHost(sessionID)
	if !ok {
		return opErrf("unsupported", "this computer's agent has no plan mode")
	}
	if root := mc.mat.RootOf(sessionID); root != sessionID {
		return opErrf("invalid", "a subagent follows its root: set the mode on session %s", root)
	}
	if err := rh.SetPermissionMode(ctx, dir, sessionID, permrules.Deny); err != nil {
		return err
	}
	mc.audit.permissionMode(sessionID, string(permrules.Deny))
	mc.rejectTreePending(dir, sessionID)
	return nil
}

// createSession is CreateSession, with a session asked for in plan put on Plan
// before anything can run in it. One that cannot be is deleted.
func (mc *machine) createSession(ctx context.Context, back backend.Backend, dir string, opts backend.CreateSessionOptions) (backend.Session, error) {
	s, err := back.CreateSession(ctx, dir, opts)
	if err != nil {
		return s, err
	}
	// before anything asks who the new session is
	mc.mat.SetSource(s.ID, back.ID())
	if opts.ModeID != "plan" {
		return s, nil
	}
	lacks, err := mc.selectorWord(ctx, dir, s.ID, opts.ModeID)
	// An engine with a plan mode that did not take it is in another mode: hold it too.
	// opencode (no OwnModes) reports the mode as asked.
	_, own := back.(backend.OwnModes)
	if err == nil && (lacks || own && s.ModeID != "plan" || mc.holdsPlan(s.ID)) {
		if err = mc.holdOnPlan(ctx, dir, s.ID); err == nil {
			s.PermissionMode = string(permrules.Deny)
		}
	}
	if err != nil {
		if derr := back.DeleteSession(ctx, dir, s.ID); derr != nil {
			logf("warning: the session %s, which could not be put on Plan, was not deleted: %v", s.ID, derr)
		}
		return backend.Session{}, fmt.Errorf("no session was created, it could not be put on Plan: %w", err)
	}
	return s, nil
}

// setSessionMode is SetMode, except for a word the engine lacks. "build" only ever
// lifts Plan to Ask, after putting the engine back in its own safe mode.
func (mc *machine) setSessionMode(ctx context.Context, dir, sessionID, mode string) (backend.Session, error) {
	lacks, err := mc.selectorWord(ctx, dir, sessionID, mode)
	if err != nil {
		return backend.Session{}, err
	}
	if !lacks && mc.holdsPlan(sessionID) {
		return mc.setHeldMode(ctx, dir, sessionID, mode)
	}
	if !lacks {
		s, err := mc.backFor(sessionID).SetMode(ctx, dir, sessionID, mode)
		// a plan mode that is Plan itself (opencode on the user's own setup)
		// answers what waits, as Plan does
		if rh, ok := mc.ruleHost(sessionID); err == nil && mode == "plan" && ok && rh.PermissionMode(sessionID) == permrules.Deny {
			mc.rejectTreePending(dir, sessionID)
		}
		return s, err
	}
	if mode == "plan" {
		if err := mc.holdOnPlan(ctx, dir, sessionID); err != nil {
			return backend.Session{}, err
		}
		return mc.backFor(sessionID).GetSession(ctx, dir, sessionID)
	}
	s, err := mc.backFor(sessionID).GetSession(ctx, dir, sessionID)
	if err != nil {
		return s, err
	}
	if safe := mc.backFor(sessionID).(backend.OwnModes).SafeMode(); safe != "" && s.ModeID != "" && s.ModeID != safe {
		if s, err = mc.backFor(sessionID).SetMode(ctx, dir, sessionID, safe); err != nil {
			return s, err
		}
	}
	if rh, ok := mc.ruleHost(sessionID); ok && mc.mat.RootOf(sessionID) == sessionID && rh.PermissionMode(sessionID) == permrules.Deny {
		if err := rh.SetPermissionMode(ctx, dir, sessionID, permrules.Ask); err != nil {
			return backend.Session{}, err
		}
		mc.audit.permissionMode(sessionID, string(permrules.Ask))
	}
	return s, nil
}

// setHeldMode is SetMode where Plan is held by galopin too: Plan before the
// engine's mode, and lifted to Ask only once the engine has left it.
func (mc *machine) setHeldMode(ctx context.Context, dir, sessionID, mode string) (backend.Session, error) {
	back := mc.backFor(sessionID)
	before, err := back.GetSession(ctx, dir, sessionID)
	if err != nil {
		return before, err
	}
	if mode == "plan" {
		if err := mc.holdOnPlan(ctx, dir, sessionID); err != nil {
			return backend.Session{}, err
		}
	}
	s, err := back.SetMode(ctx, dir, sessionID, mode)
	if err != nil || mode == "plan" || before.ModeID != "plan" {
		return s, err
	}
	if rh, ok := mc.ruleHost(sessionID); ok && mc.mat.RootOf(sessionID) == sessionID && rh.PermissionMode(sessionID) == permrules.Deny {
		if err := rh.SetPermissionMode(ctx, dir, sessionID, permrules.Ask); err != nil {
			return backend.Session{}, err
		}
		mc.audit.permissionMode(sessionID, string(permrules.Ask))
		s.PermissionMode = string(permrules.Ask)
	}
	return s, nil
}
