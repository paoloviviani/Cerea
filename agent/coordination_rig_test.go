package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/link"
	"galopin/internal/permrules"
	"galopin/internal/policy"
	"galopin/internal/sessions"
	"galopin/internal/workspaces"
)

// coordBackend is a backend for the coordination tools: sessions and
// transcripts held in memory, the agent tools' host side (asks are recorded and
// answered by a function), and a rule host that composes with the REAL
// permrules, so what a grant, the ceiling and the machine's rules do together is
// the production composition and not a canned answer.
type coordBackend struct {
	// added: another program wrote to a session since it was read.
	added atomic.Bool

	mu          sync.Mutex
	sessions    map[string]backend.Session
	dirs        map[string]string
	transcripts map[string][]backend.TranscriptEntry
	sel         map[string]permrules.Selector
	prompts     []coordPrompt
	asks        []backend.PermissionRequest
	answer      func(backend.PermissionRequest) (backend.Decision, string)
	layers      func() permrules.Layers
	handler     backend.ToolHandler
	issuer      backend.MCPIssuer
	// failAddException makes every AddException fail, for the spawn
	// inheritance tests' copy-failure case.
	failAddException bool
	// models is what Models answers; created records every CreateSession.
	models  []backend.Model
	modes   []backend.Mode
	created []backend.CreateSessionOptions
	// failList makes ListSessions fail, for the report retry test.
	failList bool
	// refuse holds what a session's prompts are refused with, tried counts
	// them; blocked holds a session's Prompt until closed; checkErr is what
	// CheckSend answers.
	refuse   map[string]error
	tried    map[string]int
	blocked  map[string]chan struct{}
	checkErr error
	// ops records Cancel and DeleteSession in order ("cancel:id", "delete:id");
	// failCancel and failDelete make one session's call fail (session_cleanup).
	ops        []string
	failCancel map[string]bool
	failDelete map[string]bool
	forgotten  []string
	// onDelete, when set, is called as each DeleteSession starts.
	onDelete func(id string)
	// staleMarks are markers of sessions the backend no longer lists.
	staleMarks map[string]backend.SpawnedBy
}

type coordPrompt struct {
	dir, session string
	prompt       backend.Prompt
}

var agentRules = []permrules.Rule{{Permission: "*", Pattern: "*", Action: permrules.Allow}}

func (c *coordBackend) ID() string      { return "coord" }
func (c *coordBackend) Version() string { return "0.0.0" }
func (c *coordBackend) Capabilities() backend.Capabilities {
	return backend.Capabilities{AgentTools: true, Permissions: true, Steer: true}
}
func (c *coordBackend) ListSessions(_ context.Context, dir string) ([]backend.Session, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.failList {
		return nil, fmt.Errorf("list failed")
	}
	var out []backend.Session
	for id, s := range c.sessions {
		if c.dirs[id] == dir {
			out = append(out, s)
		}
	}
	return out, nil
}
func (c *coordBackend) GetSession(_ context.Context, _, id string) (backend.Session, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	s, ok := c.sessions[id]
	if !ok {
		return backend.Session{}, errors.New("no such session")
	}
	return s, nil
}
func (c *coordBackend) CheckSend(context.Context, string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.checkErr
}
func (c *coordBackend) Prompt(_ context.Context, dir, id string, p backend.Prompt) error {
	c.mu.Lock()
	wait := c.blocked[id]
	c.mu.Unlock()
	if wait != nil {
		<-wait
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.refuse[id]; err != nil {
		if c.tried == nil {
			c.tried = map[string]int{}
		}
		c.tried[id]++
		return err
	}
	c.prompts = append(c.prompts, coordPrompt{dir, id, p})
	return nil
}
func (c *coordBackend) Transcript(_ context.Context, _, id string) (backend.Transcript, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return backend.Transcript{Messages: c.transcripts[id]}, nil
}
func (c *coordBackend) CreateSession(_ context.Context, dir string, o backend.CreateSessionOptions) (backend.Session, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.created = append(c.created, o)
	id := fmt.Sprintf("spawned_%d", len(c.sessions))
	s := backend.Session{ID: id, Title: o.Title, Status: backend.StatusIdle, SpawnedBy: o.SpawnedBy, CreatedAt: time.Now()}
	c.sessions[id], c.dirs[id] = s, dir
	return s, nil
}
func (c *coordBackend) RenameSession(context.Context, string, string, string) (backend.Session, error) {
	panic("not used")
}
func (c *coordBackend) DeleteSession(_ context.Context, _, id string) error {
	if c.onDelete != nil {
		c.onDelete(id)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.failDelete[id] {
		return fmt.Errorf("injected delete failure")
	}
	c.ops = append(c.ops, "delete:"+id)
	delete(c.sessions, id)
	return nil
}
func (c *coordBackend) Cancel(_ context.Context, _, id string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.failCancel[id] {
		return fmt.Errorf("injected cancel failure")
	}
	c.ops = append(c.ops, "cancel:"+id)
	return nil
}
func (c *coordBackend) SetMode(context.Context, string, string, string) (backend.Session, error) {
	panic("not used")
}
func (c *coordBackend) SetModel(context.Context, string, string, string) (backend.Session, error) {
	panic("not used")
}
func (c *coordBackend) ReplyPermission(context.Context, string, string, string, backend.Decision, string) error {
	panic("not used")
}
func (c *coordBackend) Modes(context.Context, string) ([]backend.Mode, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.modes, nil
}
func (c *coordBackend) Models(context.Context, string) ([]backend.Model, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.models, nil
}
func (c *coordBackend) Subscribe(context.Context) (<-chan backend.BackendEvent, error) {
	panic("not used")
}

func (c *coordBackend) SetToolHandler(h backend.ToolHandler) { c.handler = h }
func (c *coordBackend) SpawnMarks() map[string]backend.SpawnedBy {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]backend.SpawnedBy{}
	for id, s := range c.sessions {
		if s.SpawnedBy != nil {
			out[id] = *s.SpawnedBy
		}
	}
	for id, m := range c.staleMarks {
		out[id] = m
	}
	return out
}
func (c *coordBackend) ForgetSpawnMarks(ids ...string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, id := range ids {
		delete(c.staleMarks, id)
		if s, ok := c.sessions[id]; ok {
			s.SpawnedBy = nil
			c.sessions[id] = s
		}
		c.forgotten = append(c.forgotten, id)
	}
}
func (c *coordBackend) Ask(_ context.Context, _, _ string, req backend.PermissionRequest) (backend.Decision, string, error) {
	c.mu.Lock()
	c.asks = append(c.asks, req)
	answer := c.answer
	c.mu.Unlock()
	if answer == nil {
		return backend.DecisionOnce, "", nil
	}
	d, msg := answer(req)
	return d, msg, nil
}

func (c *coordBackend) rootOf(id string) string {
	for i := 0; i < 8; i++ {
		p := c.sessions[id].ParentID
		if p == "" {
			return id
		}
		id = p
	}
	return id
}

func (c *coordBackend) AgentRules(_ context.Context, _, id string) (backend.RuleLayers, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return backend.RuleLayers{Agent: "build", Mode: string(c.sel[c.rootOf(id)].Effective())}, nil
}
func (c *coordBackend) PermissionMode(id string) permrules.Action {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sel[c.rootOf(id)].Effective()
}
func (c *coordBackend) SetPermissionMode(_ context.Context, _, id string, mode permrules.Action) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	sel := c.sel[id]
	sel.Mode = mode
	c.sel[id] = sel
	return nil
}
func (c *coordBackend) Exceptions(id string) []permrules.Exception {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sel[id].Exceptions
}
func (c *coordBackend) AddException(_ context.Context, _, id string, e permrules.Exception) (permrules.Exception, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.failAddException {
		return permrules.Exception{}, fmt.Errorf("injected AddException failure")
	}
	sel := c.sel[id]
	next, kept := sel.With(e)
	c.sel[id] = next
	return kept, nil
}
func (c *coordBackend) RemoveException(context.Context, string, string, string) (bool, error) {
	panic("not used")
}

// SetAuto puts a root on Auto (backend.AutoHost).
func (c *coordBackend) SetAuto(_ context.Context, _, id string, classes map[string]string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	sel := c.sel[id]
	sel.Mode, sel.Auto, sel.AutoClasses = permrules.Ask, true, classes
	c.sel[id] = sel
	return nil
}

func (c *coordBackend) RefreshAuto(ctx context.Context, dir, id string, classes map[string]string) (bool, error) {
	if _, ok := c.AutoClasses(id); !ok {
		return false, nil
	}
	return true, c.SetAuto(ctx, dir, id, classes)
}

// AutoClasses is the root's Auto map (backend.AutoHost, the part the decision reads).
func (c *coordBackend) AutoClasses(id string) (map[string]string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	sel := c.sel[c.rootOf(id)]
	if !sel.Auto || sel.Effective() != permrules.Ask {
		return nil, false
	}
	return sel.AutoClasses, true
}
func (c *coordBackend) Coordination(id string) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.sel[c.rootOf(id)].Coordination...)
}
func (c *coordBackend) SetCoordination(_ context.Context, _, id string, keys []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	sel := c.sel[id]
	sel.Coordination = append([]string(nil), keys...)
	c.sel[id] = sel
	return nil
}
func (c *coordBackend) PendingAsks(context.Context) ([]backend.PermissionRequest, error) {
	return nil, nil
}
func (c *coordBackend) PlanDirs() []string      { return nil }
func (c *coordBackend) OnProcessStart(func())   {}
func (c *coordBackend) StaleDeny(string) bool   { return false }
func (c *coordBackend) StalePolicy(string) bool { return false }

var (
	_ backend.Backend  = (*coordBackend)(nil)
	_ backend.ToolHost = (*coordBackend)(nil)
	_ backend.RuleHost = (*coordBackend)(nil)
)

// coordRig is a machine with two workspaces: w1 holds sessions "caller" and
// "peer", w2 holds "other". Add more with addSession.
type coordRig struct {
	t        *testing.T
	mc       *machine
	cb       *coordBackend
	stateDir string
	w1, w2   workspaces.Workspace
	calls    int
}

// rigOpt changes a built rig (a grant, a session word): the machine has no own
// rules any more (ADR 0109), so what a rule used to say is said per session.
type rigOpt func(*coordRig)

// newCoordRig builds the rig; mutate is nil, a func(*policy.Policy) or a rigOpt.
func newCoordRig(t *testing.T, mutate any) *coordRig {
	t.Helper()
	stateDir := t.TempDir()
	reg, err := workspaces.Load(filepath.Join(stateDir, "workspaces.json"))
	if err != nil {
		t.Fatal(err)
	}
	w1, err := reg.Create("one", t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	w2, err := reg.Create("two", t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	pol := policy.Default()
	var opt rigOpt
	switch m := mutate.(type) {
	case nil:
	case func(*policy.Policy):
		if m != nil {
			m(&pol)
		}
	case rigOpt:
		opt = m
	default:
		t.Fatalf("newCoordRig: unsupported option %T", mutate)
	}
	cb := &coordBackend{
		sessions: map[string]backend.Session{}, dirs: map[string]string{},
		transcripts: map[string][]backend.TranscriptEntry{}, sel: map[string]permrules.Selector{},
	}
	mat := sessions.New(cb, pol)
	mc := newMachine(reg, cb, mat, pol)
	cb.layers = mc.live.Layers
	audit, err := newAuditLogger(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = audit.Close() })
	mc.AttachAudit(audit)
	mc.AttachReportState(stateDir)
	if mc.agentTools == nil {
		t.Fatal("the agent tools were not installed on the rig")
	}
	r := &coordRig{t: t, mc: mc, cb: cb, stateDir: stateDir, w1: w1, w2: w2}
	r.addSession(w1, "caller", "Caller", "")
	r.addSession(w1, "peer", "Peer", "")
	r.addSession(w2, "other", "Other", "")
	if opt != nil {
		opt(r)
	}
	return r
}

func (r *coordRig) addSession(w workspaces.Workspace, id, title, parent string) {
	r.t.Helper()
	s := backend.Session{ID: id, Title: title, ParentID: parent, Status: backend.StatusIdle, CreatedAt: time.Now()}
	r.cb.mu.Lock()
	r.cb.sessions[id] = s
	r.cb.dirs[id] = w.Path
	r.cb.mu.Unlock()
	r.mc.trackSession(w, s)
}

// markSpawned records that `child` was created by session_spawn from `spawner`.
func (r *coordRig) markSpawned(child, spawner string) {
	r.t.Helper()
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	s := r.cb.sessions[child]
	s.SpawnedBy = &backend.SpawnedBy{SessionID: spawner, Title: r.cb.sessions[spawner].Title}
	r.cb.sessions[child] = s
}

func (r *coordRig) say(id, role, text string, at time.Time) {
	r.t.Helper()
	r.cb.mu.Lock()
	n := len(r.cb.transcripts[id])
	msgID := fmt.Sprintf("%s_m%d", id, n)
	r.cb.transcripts[id] = append(r.cb.transcripts[id], backend.TranscriptEntry{
		Message: backend.Message{ID: msgID, Role: role, CreatedAt: at},
		Parts:   []backend.Part{{ID: msgID + "_p", MessageID: msgID, Role: role, Type: backend.PartText, Text: text}},
	})
	r.cb.mu.Unlock()
}

// call plays one tool call of session `from`: the tool part the backend's event
// stream would show (what verifyCaller demands), then the handler.
func (r *coordRig) call(from, tool string, args map[string]any) (string, error) {
	r.t.Helper()
	r.calls++
	callID := fmt.Sprintf("call_%d", r.calls)
	dir, _, operr := r.mc.resolveSession(from)
	if operr != nil {
		r.t.Fatal(operr)
	}
	r.mc.mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{WorkspaceDir: dir, SessionID: from, Event: backend.Event{
		Kind: backend.EventPart, Part: &backend.Part{
			ID: "prt_" + callID, MessageID: "msg_" + callID, Role: "assistant", Type: backend.PartTool,
			Tool: tool, CallID: callID, ToolStatus: backend.ToolRunning,
		},
	}})
	raw, _ := json.Marshal(args)
	return r.cb.handler(context.Background(), backend.ToolCall{Tool: tool, SessionID: from, CallID: callID, MessageID: "msg_" + callID, Args: raw})
}

func (r *coordRig) asks() []backend.PermissionRequest {
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	return append([]backend.PermissionRequest(nil), r.cb.asks...)
}

func (r *coordRig) prompts() []coordPrompt {
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	return append([]coordPrompt(nil), r.cb.prompts...)
}

// grant plays session.grantCoordination.
func (r *coordRig) grant(id string, keys any) (any, *link.OpError) {
	raw, _ := json.Marshal(map[string]any{"sessionId": id, "keys": keys})
	return r.mc.opSessionGrantCoordination(context.Background(), raw)
}

func (r *coordRig) audit() []map[string]any { return auditRows(r.t, r.stateDir) }

// withRule: what the machine's own rule on a key used to say, said as the
// caller on Allow (allow) or a local deny of the agents class (deny; a deny
// covers every key, not one).
func withRule(key, action string) any {
	switch action {
	case "allow":
		return withAgentsRule("allow")
	case "deny":
		return withDeny("agents")
	}
	panic("withRule: " + action)
}

// withAgentsRule puts the caller on Allow, where every coordination call runs.
func withAgentsRule(action string) any {
	if action != "allow" {
		panic("withAgentsRule: " + action)
	}
	return rigOpt(func(r *coordRig) {
		sel := r.cb.sel["caller"]
		sel.Mode = permrules.Allow
		r.cb.sel["caller"] = sel
	})
}

// withDeny is the owner's local --deny CLASS.
func withDeny(classes ...string) func(*policy.Policy) {
	return func(p *policy.Policy) { p.Permission.Deny = append(p.Permission.Deny, classes...) }
}

func (b *coordBackend) Changed(context.Context, string, string, func(string, bool) bool) bool {
	return b.added.Load()
}
