package main

// The machine's side of several agents: wiring one that became ready, the hello
// that names them all, and agents.list / agents.setDefault (PROTOCOL.md §6).

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"galopin/internal/backend"
	"galopin/internal/link"
	"galopin/internal/policy"
)

// attach wires an agent that became ready while galopin runs, and reconnects so
// Cerea learns of it.
func (mc *machine) attach(ctx context.Context, b backend.Backend) {
	mc.attaching.Lock()
	defer mc.attaching.Unlock()
	// In the set before its events are read: an ask is decided by the backend
	// that owns the session.
	mc.wirePermissions(b)
	mc.wireTools(b)
	mc.mcpSrv.offer(b)
	mc.engines.add(b, mc.agents.rank)
	if mc.wireUsage != nil {
		mc.wireUsage(b)
	}
	if err := mc.mat.AddSource(ctx, b); err != nil {
		logf("warning: could not follow %s: %v", b.ID(), err)
	}
	mc.auditDroppedExceptions(b)
	mc.trackBackend(ctx, b)
	// An agent started again: what is held of its sessions is read anew.
	for _, id := range mc.sessionsOf(b) {
		mc.mat.Reseed(id)
	}
	mc.answerPendingOf(ctx, b)
}

// agentsChanged is run once an agent is ready or stopped being so: Cerea learns
// it from a new hello, and what waited for that agent's sessions is looked at
// again.
func (mc *machine) agentsChanged(ctx context.Context) {
	mc.engines.arrange(mc.agents.rank)
	if mc.agentTools != nil {
		go mc.agentTools.recover(ctx)
	}
	if mc.lnk != nil {
		mc.lnk.Reconnect()
	}
}

// trackBackend learns the sessions one agent has in the workspaces.
func (mc *machine) trackBackend(ctx context.Context, b backend.Backend) {
	for _, w := range mc.workspaces.List(true) {
		lctx, cancel := context.WithTimeout(ctx, 6*agentListTimeout)
		list, _, err := listOf(lctx, b, w.Path)
		cancel()
		if err != nil {
			logf("warning: listing sessions for workspace %q (%s): %v", w.Name, w.Path, err)
			continue
		}
		for _, s := range list {
			mc.mat.SetSource(s.ID, b.ID())
			mc.trackSession(w, s)
		}
	}
}

func (mc *machine) auditDroppedExceptions(b backend.Backend) {
	d, ok := b.(interface{ DroppedBroadExceptions() []string })
	if !ok {
		return
	}
	for _, x := range d.DroppedBroadExceptions() {
		logf("permissions: dropped a saved approval that allowed every edit (%s); it asks again, one file at a time", x)
		if mc.audit != nil {
			sess, perm, _ := strings.Cut(x, " ")
			mc.audit.permissionSavedDropped(sess, perm)
		}
	}
}

func (mc *machine) engineOf(b backend.Backend) string {
	if mc.agents == nil {
		return ""
	}
	return mc.agents.engineOf(b)
}

// hello is buildHello over every running agent, the default first.
func (mc *machine) hello(pol policy.Policy) link.Hello {
	all := mc.backs()
	h := buildHello(all[0], pol)
	h.Backends = []link.BackendInfo{}
	for _, b := range all {
		if mc.agents != nil && !mc.agents.offered(b) {
			continue
		}
		info := backendInfo(b)
		info.Engine = mc.engineOf(b)
		h.Backends = append(h.Backends, info)
		if b.Capabilities().AgentTools && pol.AgentToolsAllowed() {
			h.Machine.Capabilities["delegateProfiles"] = true
			h.Machine.Capabilities["relayedCoordination"] = true
			h.Machine.Capabilities["relayedByRule"] = true
		}
	}
	return h
}

// backendArg is the agent an op names by its backend id, the default when it
// names none.
func (mc *machine) backendArg(id string) (backend.Backend, *link.OpError) {
	if id == "" {
		return mc.defaultBack(), nil
	}
	if b, ok := mc.backByID(id); ok {
		return b, nil
	}
	return nil, notFound("backend")
}

type agentsAnswer struct {
	Agents []agentInfo `json:"agents"`
	then   func()
}

// Answered implements link.AfterAnswer.
func (a agentsAnswer) Answered() {
	if a.then != nil {
		a.then()
	}
}

func (mc *machine) agentsAnswer() agentsAnswer {
	if mc.agents == nil {
		return agentsAnswer{Agents: []agentInfo{}}
	}
	return agentsAnswer{Agents: mc.agents.list(mc.engineOf(mc.defaultBack()))}
}

func (mc *machine) opAgentsList() (any, *link.OpError) { return mc.agentsAnswer(), nil }

// opAgentsSetSetup puts an agent on Cerea's settings or the user's own, and
// restarts it (ADR 0180).
func (mc *machine) opAgentsSetSetup(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		Engine string `json:"engine"`
		Setup  string `json:"setup"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if mc.agents == nil {
		return nil, opErrf("invalid", "this computer has no coding agent")
	}
	if why := mc.agents.setupRefusal(a.Engine, a.Setup); why != "" {
		return nil, opErrf("invalid", "%s", why)
	}
	back, starting := mc.agents.backendOf(a.Engine)
	if starting {
		return nil, opErrf("conflict", "%s is starting. Try again in a moment.", agentName(a.Engine))
	}
	if back != nil && mc.agentBusy(back) {
		return nil, opErrf("conflict", "A session of %s is working. Stop it or wait for it to finish, then try again.", agentName(a.Engine))
	}
	then, err := mc.agents.changeSetup(mc.runCtx(), a.Engine, a.Setup)
	if err != nil {
		return nil, opErrf("backend", "the setup could not be saved: %v", err)
	}
	if mc.audit != nil {
		mc.audit.agentsSetSetup(a.Engine, a.Setup)
	}
	res := mc.agentsAnswer()
	res.then = then
	return res, nil
}

// opAgentsTools adds Cerea's tools to an agent's own settings, or removes them:
// the one thing galopin writes there, and only when the user asks.
func (mc *machine) opAgentsTools(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		Engine  string `json:"engine"`
		Install bool   `json:"install"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if mc.agents == nil || !mc.agents.listed(a.Engine) {
		return nil, opErrf("invalid", "that agent is not on this computer")
	}
	switch err := setUserTools(a.Engine, filepath.Dir(mc.policyPath), a.Install); {
	case errors.Is(err, errToolsConflict):
		return nil, opErrf("conflict", "%s: %v.", agentName(a.Engine), err)
	case err != nil:
		return nil, opErrf("invalid", "%s: %v.", agentName(a.Engine), err)
	}
	if mc.audit != nil {
		mc.audit.agentsTools(a.Engine, a.Install)
	}
	return mc.agentsAnswer(), nil
}

// runCtx outlives a request: what an op leaves running uses it.
func (mc *machine) runCtx() context.Context {
	if mc.ctx != nil {
		return mc.ctx
	}
	return context.Background()
}

func (mc *machine) opAgentsSetDefault(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		Engine string `json:"engine"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	ready := false
	var err error
	if mc.agents != nil && a.Engine != "" {
		ready, err = mc.agents.setDefault(a.Engine)
	}
	if !ready {
		return nil, opErrf("invalid", "that agent is not ready on this computer")
	}
	if err != nil {
		return nil, opErrf("backend", "the default agent could not be saved: %v", err)
	}
	mc.engines.arrange(mc.agents.rank)
	if mc.audit != nil {
		mc.audit.agentsSetDefault(a.Engine)
	}
	res := mc.agentsAnswer()
	res.then = func() {
		if mc.lnk != nil {
			mc.lnk.Reconnect()
		}
	}
	return res, nil
}
