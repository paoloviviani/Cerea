package main

// What stands between galopin and a turn (ADR 0180): every way a turn starts
// (a prompt, a command, a compaction, another session's message, a report)
// asks here first.

import (
	"context"
	"errors"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// turnRefusal is a turn galopin does not start, with the op error it becomes.
type turnRefusal struct {
	code, message string
	details       any
}

func (r *turnRefusal) Error() string { return r.message }

// Is: a refused turn was never sent.
func (r *turnRefusal) Is(target error) bool { return target == backend.ErrNotSent }

const (
	refusedOwnSetup = "Your administrator no longer allows models outside Pystino. This agent is going back to Cerea's settings: send it again in a moment."
	refusedModel    = "Your administrator allows only Pystino's models. Choose a Pystino model for this session."
	refusedRestart  = "This agent is restarting under Cerea's settings. Send it again in a moment."
)

// checkTurn refuses a turn that may not start now. force is the user's "send it
// all the same" to a session that may be open in a terminal; nothing else sets it.
func (mc *machine) checkTurn(ctx context.Context, back backend.Backend, dir, sessionID string, force bool) error {
	// A session put on Plan before its agent went onto the user's own setup.
	if back.Capabilities().NoPlan && mc.permissionMode(sessionID) == string(permrules.Deny) {
		return &turnRefusal{code: "unsupported", message: backend.ErrNoPlan.Error()}
	}
	if err := mc.checkOwnModels(ctx, back, dir, sessionID); err != nil {
		return err
	}
	if e, ok := back.(backend.ElsewhereChecker); ok && !force && e.OpenElsewhere(ctx, dir, sessionID) {
		return &backend.OpenElsewhereError{Force: true, Agent: agentName(mc.engineOf(back))}
	}
	// What a terminal added is shown before the turn that follows it.
	mc.refresh(ctx, sessionID)
	return nil
}

// checkOwnModels holds once Cerea has turned models outside Pystino off on a
// computer paired to use them: at once, before the agents are back under
// Cerea's settings.
func (mc *machine) checkOwnModels(ctx context.Context, back backend.Backend, dir, sessionID string) error {
	if !mc.pol.Cerea.Off() || !mc.pol.OwnPaired() && !mc.pol.AllowFreeModels {
		return nil
	}
	refuse := func(message string) error { return &turnRefusal{code: "forbidden", message: message} }
	if mc.agents != nil && mc.agents.ownSetup(back) {
		return refuse(refusedOwnSetup)
	}
	s, err := back.GetSession(ctx, dir, sessionID)
	if err != nil {
		if errors.Is(err, backend.ErrSessionNotFound) {
			return nil // the send itself says so
		}
		return err
	}
	switch {
	case s.ModelID != "":
		if !mc.modelAllowed(ctx, back, dir, s.ModelID) {
			return refuse(refusedModel)
		}
	case mc.agents != nil && mc.agents.restarting(back):
		// its default model may still be one of the agent's own
		return refuse(refusedRestart)
	}
	return nil
}

// refresh reads a session again if another program added to it.
func (mc *machine) refresh(ctx context.Context, sessionID string) {
	if mc.mat != nil {
		mc.mat.Refresh(ctx, sessionID)
	}
}

// send starts a turn, unless checkTurn refuses it.
func (mc *machine) send(ctx context.Context, back backend.Backend, dir, sessionID string, p backend.Prompt) error {
	if err := mc.checkTurn(ctx, back, dir, sessionID, false); err != nil {
		return err
	}
	return back.Prompt(ctx, dir, sessionID, p)
}
