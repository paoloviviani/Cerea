package main

// The administrator's switch (ADR 0180): welcome.features.ownModels, and what
// changing it does to the agents that run.

import (
	"context"
	"slices"
	"time"

	"galopin/internal/backend"
)

// ownModelsWord takes in a welcome's word. It can only take away what the
// pairing allows; on a computer paired with Pystino's models it changes
// nothing.
func (mc *machine) ownModelsWord(ctx context.Context, word *bool) {
	changed, err := mc.pol.Cerea.Set(word)
	if err != nil {
		logf("warning: could not remember what the administrator allows: %v", err)
	}
	if mc.agents != nil && mc.pol.Cerea.Known() {
		mc.agents.decidePending(ctx)
	}
	if !changed || !mc.pol.OwnPaired() && !mc.pol.AllowFreeModels {
		return
	}
	off := mc.pol.Cerea.Off()
	if off {
		logf("the administrator allows only Pystino's models: the agents go back to Cerea's settings")
	} else {
		logf("the administrator allows models outside Pystino: the agents restart when they are idle")
	}
	if mc.agents != nil {
		mc.agents.restartAll(ctx, off)
	}
	// This connection's hello said what held before.
	if mc.lnk != nil {
		go mc.lnk.Reconnect()
	}
}

// sessionsOf is the tracked sessions of one backend.
func (mc *machine) sessionsOf(b backend.Backend) []string {
	id := b.ID()
	return slices.DeleteFunc(mc.mat.TrackedIDs(), func(s string) bool { return mc.mat.Source(s) != id })
}

// working says a session has a turn or a waited-for command under way, or
// something of it waits for the user.
func (mc *machine) working(sessionID string) bool {
	status, _ := mc.mat.Status(sessionID)
	return status == backend.StatusBusy || status == backend.StatusRetry || mc.mat.Working(sessionID) ||
		mc.mat.PendingPermissions(sessionID) > 0 || len(mc.mat.PendingQuestionRequests(sessionID)) > 0
}

// retireAgent stops what a backend is doing, before it is restarted, so that
// its sessions end their turns and do not stay busy for ever.
func (mc *machine) retireAgent(ctx context.Context, b backend.Backend) {
	ctx, cancel := context.WithTimeout(ctx, retireWait)
	defer cancel()
	var stopped []string
	for _, id := range mc.sessionsOf(b) {
		if dir, ok := mc.mat.WorkspaceDir(id); ok && mc.working(id) {
			if err := b.Cancel(ctx, dir, id); err != nil {
				logf("warning: stopping a turn before %s restarts: %v", b.ID(), err)
			}
			stopped = append(stopped, id)
		}
	}
	for ctx.Err() == nil && slices.ContainsFunc(stopped, func(id string) bool {
		status, _ := mc.mat.Status(id)
		return status == backend.StatusBusy
	}) {
		time.Sleep(100 * time.Millisecond)
	}
	mc.mat.WithdrawPendingOf(b.ID())
}

// retireWait bounds how long a turn is given to stop.
const retireWait = 5 * time.Second

// agentBusy says one of the backend's sessions is working.
func (mc *machine) agentBusy(b backend.Backend) bool {
	return slices.ContainsFunc(mc.sessionsOf(b), mc.working)
}
