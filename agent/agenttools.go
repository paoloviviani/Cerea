package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"galopin/internal/backend"
	"galopin/internal/decide"
	"galopin/internal/permrules"
	"galopin/internal/workspaces"
)

// The agent-coordination tools (PROTOCOL.md §6 "Agent tools"): the machine's
// half. The backend relays a tool call here with the calling session's id;
// this file gates it, raises galopin's own approval, and does the work. The
// numbers below are the specified limits.
const (
	// maxSpawnDepth: a session at this depth in the spawn chain cannot spawn.
	maxSpawnDepth = 2
	// maxLivePerRoot: spawned sessions that are live at once, per spawn root.
	maxLivePerRoot = 3
	// spawnsPerWindow attempts per root within spawnWindow.
	spawnsPerWindow = 6
	spawnWindow     = 10 * time.Minute
	// maxHop is the highest hop a session_send may carry.
	maxHop = 3
	// sendsPerWindow per ordered sender→target pair within sendWindow.
	sendsPerWindow = 5
	sendWindow     = time.Minute
	// maxToolText caps a spawn prompt / send text, so a card never shows a
	// truncation the model did not make.
	maxToolText = 8 << 10
	// spawnLiveGrace: a spawned session counts as live this long even before
	// its first busy status arrives.
	spawnLiveGrace = 30 * time.Second
	// callVerifyWait: how long a relayed call waits for its own tool part to
	// show up on the event stream before it is refused as unverifiable.
	callVerifyWait = 5 * time.Second
)

// agentTools is the machine's coordination state: the rate windows. The
// spawn tree itself lives in the backend's persisted markers.
type agentTools struct {
	mc   *machine
	host backend.ToolHost
	now  func() time.Time

	mu       sync.Mutex
	spawnLog map[string][]time.Time // root session -> spawn attempts
	sendLog  map[string][]time.Time // "from>to" -> sends
	born     map[string]time.Time   // spawned session -> when
	// scheduleLog is the schedule tools' rate window: root session -> changes.
	scheduleLog map[string][]time.Time

	// doneDetail is the reason of the next "done" audit row, set by a tool
	// handler that has something to say about its own success (the spawn's
	// inherited-exception count) and taken by the dispatch loop right after.
	// Tools run one at a time through here, so a plain field cannot cross.
	doneDetail string

	// reports is the delegate report-back state (agenttools_report.go); async
	// runs its slow work off the event loop (tests run it inline).
	reports *reportState
	async   func(func())
	// retryBase is the first wait of a report delivery's retry (doubling).
	retryBase time.Duration
	// cancelWait is how long a cancelled background task waits for its
	// siblings before the note goes out (0: at once, for tests).
	cancelWait time.Duration

	// afterFunc runs f after d (time.AfterFunc; tests drive it by hand).
	afterFunc func(d time.Duration, f func())

	// stateDir holds profiles.json (agenttools_profiles.go); set by attachState.
	stateDir string
	// profilesMu serialises writes of profiles.json (reads are of a whole file
	// recoverMu makes one recover run at a time.
	recoverMu sync.Mutex
	// that is only ever replaced by rename).
	profilesMu sync.Mutex

	// calls stands in for the link's machine calls in tests; nil means the
	// machine's live link (agenttools_schedule.go).
	calls machineCaller

	// connectorNames is, per session, the display name of each connector id its
	// last connector_list showed, for the card of a later connector_call (under
	// mu). The id is all a call names; the name is for the person reading.
	connectorNames map[string]map[string]string

	// runTokens is, per session, the held token of its run tool endpoint
	// (under mu; agenttools_runtools.go). Never logged, never persisted.
	runTokens map[string]runToken
	// runTokenLocks is, per session, the lock one renewal is done under.
	runTokenLocks map[string]*sync.Mutex

	// gatewayCache holds recent transcribe and extract_document results, keyed by
	// session, tool, file revision and arguments, so the next part of a long text
	// is read without a second, billed call (under mu; agenttools_gateway.go).
	gatewayCache map[string]gatewayCached
}

// installAgentTools wires the tools when a backend has them.
func (mc *machine) installAgentTools() {
	discovering := mc.agents != nil && mc.agents.discovering
	if mc.agentTools != nil || !mc.pol.AgentToolsAllowed() || !discovering && !slices.ContainsFunc(mc.backs(), hasAgentTools) {
		return
	}
	at := newAgentTools(mc, toolHosts{mc})
	mc.agentTools = at
	mc.delegates = func(caller, target string) bool { return at.IsDelegatePair(caller, target) != notDelegates }
	for _, b := range mc.backs() {
		mc.wireTools(b)
	}
}

func hasAgentTools(b backend.Backend) bool {
	_, ok := b.(backend.ToolHost)
	return ok && b.Capabilities().AgentTools
}

// wireTools has a backend's tool calls answered here.
func (mc *machine) wireTools(b backend.Backend) {
	if host, ok := b.(backend.ToolHost); ok && mc.agentTools != nil && hasAgentTools(b) {
		host.SetToolHandler(mc.agentTools.handle)
	}
}

// toolHosts is every backend's tool host as one: an approval is raised in the
// calling session's agent, and the spawn marks, which the limits and the
// delegate rule read, are those of all of them.
type toolHosts struct{ mc *machine }

func (h toolHosts) SetToolHandler(fn backend.ToolHandler) {
	for _, b := range h.mc.backs() {
		if host, ok := b.(backend.ToolHost); ok {
			host.SetToolHandler(fn)
		}
	}
}

func (h toolHosts) Ask(ctx context.Context, dir, sessionID string, req backend.PermissionRequest) (backend.Decision, string, error) {
	host, ok := h.mc.backFor(sessionID).(backend.ToolHost)
	if !ok {
		return backend.DecisionReject, "", errors.New("this session's agent cannot ask for approval")
	}
	return host.Ask(ctx, dir, sessionID, req)
}

func (h toolHosts) SpawnMarks() map[string]backend.SpawnedBy {
	out := map[string]backend.SpawnedBy{}
	for _, b := range h.mc.backs() {
		if host, ok := b.(backend.ToolHost); ok {
			for id, m := range host.SpawnMarks() {
				m.Backend = b.ID()
				out[id] = m
			}
		}
	}
	return out
}

func (h toolHosts) ForgetSpawnMarks(ids ...string) {
	for _, b := range h.mc.backs() {
		if host, ok := b.(backend.ToolHost); ok {
			host.ForgetSpawnMarks(ids...)
		}
	}
}

func newAgentTools(mc *machine, host backend.ToolHost) *agentTools {
	at := &agentTools{
		mc: mc, host: host, now: time.Now,
		spawnLog: map[string][]time.Time{}, sendLog: map[string][]time.Time{}, born: map[string]time.Time{},
		scheduleLog: map[string][]time.Time{},
		async:       func(f func()) { go f() },
		afterFunc:   func(d time.Duration, f func()) { time.AfterFunc(d, f) },
		reports:     newReportState(),
		retryBase:   2 * time.Second,
		cancelWait:  cancelWindow,
	}
	// The delegate rule of the decision function (decide.DelegateHook).
	mc.delegates = func(caller, target string) bool { return at.IsDelegatePair(caller, target) != notDelegates }
	return at
}

func refuse(format string, args ...any) error {
	return &backend.ToolRefusal{Message: fmt.Sprintf(format, args...)}
}

// handle is the backend.ToolHandler: verify the caller, then dispatch.
func (at *agentTools) handle(ctx context.Context, call backend.ToolCall) (string, error) {
	if err := at.verifyCaller(ctx, call); err != nil {
		at.mc.audit.agentTool(call.Tool, call.SessionID, "", "refused", "unverified caller")
		return "", err
	}
	return at.dispatch(ctx, call)
}

// dispatch runs a call whose caller is already proven: by the matching tool
// part on the event stream (handle), or by the per-session MCP token (mcp.go).
// Every gate below is the same for both.
func (at *agentTools) dispatch(ctx context.Context, call backend.ToolCall) (string, error) {
	dir, workspaceID, operr := at.mc.resolveSession(call.SessionID)
	if operr != nil {
		at.mc.audit.agentTool(call.Tool, call.SessionID, "", "refused", "session not tracked")
		return "", refuse("this session is not one galopin tracks; tools that coordinate sessions are unavailable in it")
	}
	caller, err := at.mc.backFor(call.SessionID).GetSession(ctx, dir, call.SessionID)
	if err != nil {
		return "", err
	}
	tc := &toolCaller{dir: dir, workspaceID: workspaceID, session: caller}
	var out, reason string
	var to string
	switch call.Tool {
	case "session_list":
		out, err = at.list(ctx, tc, call)
	case "session_spawn":
		out, to, err = at.spawn(ctx, tc, call)
	case "session_committee":
		out, to, err = at.committee(ctx, tc, call)
	case "session_cleanup":
		out, to, err = at.cleanup(ctx, tc, call)
	case "session_profiles":
		out, err = at.profiles()
	case "session_send":
		out, to, err = at.send(ctx, tc, call)
	case "session_read":
		out, to, err = at.read(ctx, tc, call)
	case "connector_list":
		out, err = at.connectorListTool(ctx, tc, call)
	case "connector_call":
		out, to, err = at.connectorCallTool(ctx, tc, call)
	case "ask_user":
		out, err = at.askUser(ctx, tc, call)
	case "transcribe":
		out, to, err = at.transcribeTool(ctx, tc, call)
	case "extract_document":
		out, to, err = at.extractDocumentTool(ctx, tc, call)
	case "show_user":
		out, err = at.showUser(ctx, tc, call)
	case "schedule_list":
		out, err = at.scheduleList(ctx, tc, call)
	case "schedule_create":
		out, to, err = at.scheduleCreate(ctx, tc, call)
	case "schedule_update":
		out, to, err = at.scheduleUpdate(ctx, tc, call)
	case "schedule_delete":
		out, to, err = at.scheduleDelete(ctx, tc, call)
	case "schedule_again":
		out, to, err = at.scheduleAgain(ctx, tc, call)
	default:
		err = refuse("unknown tool %q", call.Tool)
	}
	// A schedule tool's subject is a schedule (its id, or a new one's name),
	// not a session: it goes in the row's schedule field.
	audit := at.mc.audit.agentTool
	if strings.HasPrefix(call.Tool, "schedule_") {
		audit = at.mc.audit.agentToolSchedule
	}
	switch {
	case err == nil:
		audit(call.Tool, call.SessionID, to, "done", at.takeDoneDetail())
	default:
		if r, ok := err.(*backend.ToolRefusal); ok {
			reason = r.Message
		} else {
			reason = "failed"
		}
		if ctx.Err() != nil {
			reason = "aborted"
		}
		audit(call.Tool, call.SessionID, to, "refused", reason)
	}
	return out, err
}

// takeDoneDetail returns and clears the pending "done" reason, empty when the
// tool had nothing to add.
func (at *agentTools) takeDoneDetail() string {
	at.mu.Lock()
	defer at.mu.Unlock()
	detail := at.doneDetail
	at.doneDetail = ""
	return detail
}

type toolCaller struct {
	dir, workspaceID string
	session          backend.Session
}

// verifyCaller proves the relayed call is a real, unfinished call of that
// tool in that session: the event stream must show a matching tool part. A
// session id alone (anyone holding the relay token can write one) never
// borrows another session's standing.
func (at *agentTools) verifyCaller(ctx context.Context, call backend.ToolCall) error {
	if call.CallID == "" {
		return refuse("this call carries no call id, so galopin cannot tell which session made it")
	}
	deadline := time.Now().Add(callVerifyWait)
	for {
		if at.mc.mat.ActiveToolCall(call.SessionID, call.Tool, call.CallID) {
			return nil
		}
		if time.Now().After(deadline) {
			return refuse("galopin could not match this call to a running %s call in the session", call.Tool)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// listed is one session of the machine's fresh listing.
type listed struct {
	s  backend.Session
	ws workspaces.Workspace
}

// allSessions is the machine's non-archived sessions, tracked as a side
// effect (as session.list does), so a galopin restarted since they were
// created still addresses them. whole is false when an agent could not list:
// a session missing from the answer may then still be there.
func (at *agentTools) allSessions(ctx context.Context) (all []listed, whole bool, err error) {
	return at.allSessionsNoting(ctx, nil)
}

// allSessionsNoting is allSessions, noting in failed the agents that could not list.
func (at *agentTools) allSessionsNoting(ctx context.Context, failed map[string]bool) (all []listed, whole bool, err error) {
	var flat []backend.Session
	var wsIDs []string
	whole = at.mc.agents == nil || !at.mc.agents.missing()
	hung := map[string]bool{}
	for _, w := range at.mc.workspaces.List(false) {
		list, complete, err := at.mc.listSessions(ctx, w.Path, hung, failed)
		if err != nil {
			return nil, false, err
		}
		whole = whole && complete
		for _, s := range list {
			at.mc.trackSession(w, s)
			flat = append(flat, s)
			wsIDs = append(wsIDs, w.ID)
			all = append(all, listed{s: s, ws: w})
		}
	}
	enriched := at.mc.enrichAll(flat, wsIDs)
	for i := range all {
		all[i].s = enriched[i]
	}
	return all, whole, nil
}

// noSuchSession adds, to a "not found", that an agent could not be asked.
func noSuchSession(msg string, whole bool) string {
	if whole {
		return msg
	}
	return msg + " (an agent on this computer could not be listed just now; try again)"
}

func modeLabel(id string) string {
	if id == "" {
		return "default"
	}
	return id
}

// statusWord is a session's state as an agent is told it: one waiting on its
// own background command is not idle.
func (at *agentTools) statusWord(s backend.Session) string {
	if b := at.mc.mat.Background(s.ID); b != nil && b.Running > 0 && s.Status == backend.StatusIdle {
		return "background command running"
	}
	return string(s.Status)
}

// list implements session_list: every top-level session, plus the subagents
// at or below the caller in its own tree (a finished task child drops out
// of the conversation's view, and only the listing still names it). Other
// trees' subagents stay out: a caller sees all top-level sessions and the
// subagents at or below itself in its own tree.
func (at *agentTools) list(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, error) {
	all, whole, err := at.allSessions(ctx)
	if err != nil {
		return "", err
	}
	type row struct {
		SessionID   string `json:"sessionId"`
		Title       string `json:"title"`
		WorkspaceID string `json:"workspaceId"`
		Workspace   string `json:"workspace"`
		Mode        string `json:"mode"`
		Status      string `json:"status"`
		// ParentID and Agent mark an own-tree subagent: who spawned it and
		// the subagent type it was started as (opencode's session agent,
		// when the record carries it).
		ParentID string `json:"parentId,omitempty"`
		Agent    string `json:"agent,omitempty"`
		// LastActivity is the session's RFC 3339 update time, so "finished
		// hours ago" is visible; absent when the record carries no time.
		LastActivity string             `json:"lastActivity,omitempty"`
		SpawnedBy    *backend.SpawnedBy `json:"spawnedBy,omitempty"`
		Note         string             `json:"note,omitempty"`
	}
	callerRoot := at.mc.mat.RootOf(tc.session.ID)
	titles := make(map[string]string, len(all))
	for _, l := range all {
		titles[l.s.ID] = l.s.Title
	}
	rows := []row{}
	for _, l := range all {
		if l.s.ParentID != "" {
			// A subagent is listed only below its own caller: same tree is
			// not enough (that would show a subagent its siblings), it
			// must sit strictly below the caller. The send gate is
			// unchanged: a listed id here is still no session_send target.
			if at.mc.mat.RootOf(l.s.ID) != callerRoot || !at.mc.mat.Below(l.s.ID, tc.session.ID) {
				continue
			}
			r := row{
				SessionID: l.s.ID, Title: l.s.Title, WorkspaceID: l.ws.ID, Workspace: l.ws.Name,
				Mode: modeLabel(l.s.ModeID), Status: at.statusWord(l.s),
				ParentID: l.s.ParentID, Agent: l.s.Agent,
			}
			if !l.s.UpdatedAt.IsZero() {
				r.LastActivity = l.s.UpdatedAt.UTC().Format(time.RFC3339)
			}
			// task_id is the child's own session id (opencode's task tool
			// output carries it), so this row is the resume handle.
			const resume = "resume it with task, task_id = this sessionId; read it with session_read; not a session_send target"
			if l.s.ParentID == tc.session.ID {
				r.Note = "your subagent (" + resume + ")"
			} else if parentTitle := titles[l.s.ParentID]; parentTitle != "" {
				r.Note = fmt.Sprintf("subagent of your subagent %q (%s)", parentTitle, resume)
			} else {
				r.Note = "your subagent (" + resume + ")"
			}
			rows = append(rows, r)
			continue
		}
		r := row{
			SessionID: l.s.ID, Title: l.s.Title, WorkspaceID: l.ws.ID, Workspace: l.ws.Name,
			Mode: modeLabel(l.s.ModeID), Status: at.statusWord(l.s), SpawnedBy: l.s.SpawnedBy,
		}
		if at.mc.mat.RootOf(l.s.ID) == callerRoot || l.s.ID == tc.session.ParentID {
			// A row in the caller's own tree. A top-level session sees its
			// own row; a task subagent sees its parent's (or its root's) and
			// must be told where its report goes instead, so it does not pick
			// the row as a session_send target the way one once picked an
			// unrelated session after this note refused its parent. The
			// parent's id comes from the session record too, so the note
			// still shows when the tree has not learned the edge yet.
			switch {
			case tc.session.ParentID != "" && l.s.ID == tc.session.ParentID:
				r.Note = fmt.Sprintf("your parent %q: report to it in your final message; the result is delivered automatically, do not session_send it", l.s.Title)
			case tc.session.ParentID != "":
				r.Note = "your session tree's root: report to your parent in your final message; it is delivered automatically, do not session_send anything in this tree"
			default:
				r.Note = "your own session tree: not a session_send target"
			}
		}
		rows = append(rows, r)
	}
	// Other computers (ADR 0121): rows of the owner's other computers, and a
	// note when they could not be had. With none of that the answer is the
	// array it always was.
	remote, computers, note := at.remoteList(ctx, tc, listWantsComputers(call.Args))
	if !whole {
		note = strings.TrimSpace("An agent on this computer could not be listed, so its sessions are missing here. " + note)
	}
	if len(remote) == 0 && computers == nil && note == "" {
		body, err := json.Marshal(rows)
		return string(body), err
	}
	out := map[string]any{"sessions": rows}
	if len(remote) > 0 {
		out["remoteSessions"] = remote
	}
	if computers != nil {
		out["computers"] = computers
	}
	if note != "" {
		out["note"] = note
	}
	body, err := json.Marshal(out)
	return string(body), err
}

// spawnChain follows a session's spawnedBy links to the top: its depth (0 for
// a session nobody spawned) and its root.
func spawnChain(marks map[string]backend.SpawnedBy, id string) (depth int, root string) {
	root = id
	for i := 0; i < 16; i++ { // bounded: a marker cycle must not loop
		m, ok := marks[root]
		if !ok {
			return depth, root
		}
		depth++
		if m.ComputerID != "" {
			// Started from another computer (ADR 0121): its spawner is a
			// session there, which nothing here follows. The session is its
			// own root, and Cerea's ledger holds the depth across computers.
			return depth, root
		}
		root = m.SessionID
	}
	return depth, root
}

// spawnMode resolves the mode a spawned session gets and whether that is an
// ESCALATION: a mode that may be less restricted than the caller's. It returns
// the caller's own mode for "" / "inherit" ("" = the backend's default, which is
// the caller's own when it has none). Only two cases are not escalations: the
// caller's own mode, and `plan` asked by a caller running `build` or the
// backend's default (plan is the read-only built-in; it is stricter than build,
// but a custom mode could be stricter still, so a custom caller asking for plan
// is a card). Any other name could be less restricted than the caller and
// galopin has no order to compare modes by. An escalation is not refused: it
// always shows the card, whatever the machine's rule for session_spawn says,
// and the card names the mode and the caller's.
func spawnMode(callerMode, requested string) (mode string, escalates bool) {
	requested = strings.TrimSpace(requested)
	if requested == "" || requested == "inherit" {
		return callerMode, false
	}
	if requested == callerMode {
		return requested, false
	}
	if requested == "plan" && (callerMode == "" || callerMode == "build") {
		return requested, false
	}
	return requested, true
}

// crossMode is spawnMode for a child on another agent. Plan stays Plan; a
// spawner in a mode of its own agent that the other has no equal of starts no
// session, since what that mode forbids cannot be told. onPlan says the child
// is held on Plan.
func (at *agentTools) crossMode(tc *toolCaller, from, to backend.Backend, asked string) (mode string, escalates, onPlan bool, err error) {
	rules, ok := from.(backend.RuleHost)
	if _, takes := to.(backend.RuleHost); !ok || !takes {
		return "", false, false, refuse("no session was created: what restricts this session cannot be carried to another agent")
	}
	current := tc.session.ModeID
	if at.mc.rootState(rules, tc.session.ID).Mode == permrules.Deny || current == "plan" || asked == "plan" {
		return "plan", false, true, nil
	}
	restricted := current != "" && current != "build"
	if own, ok := from.(backend.OwnModes); ok {
		restricted = own.Restricts(current)
	}
	if restricted {
		return "", false, false, refuse("no session was created: this session is in the mode %q, which %s has no equal of", current, agentName(at.mc.engineOf(to)))
	}
	if asked == "" || asked == "inherit" || asked == "build" {
		return "", false, false, nil
	}
	return asked, true, false, nil // one of the other agent's modes: a person decides
}

// carryAuto puts a child on its spawner's Auto map, when the spawner is on Auto.
// An agent with no Auto leaves the child on Ask, which is stricter.
func (at *agentTools) carryAuto(ctx context.Context, tc *toolCaller, from, to backend.Backend, childID string) error {
	source, ok := from.(backend.AutoHost)
	target, takes := to.(backend.AutoHost)
	if !ok || !takes {
		return nil
	}
	classes, auto := source.AutoClasses(at.mc.mat.RootOf(tc.session.ID))
	if !auto {
		return nil
	}
	return target.SetAuto(ctx, tc.dir, childID, classes)
}

// ownSetupNote is what a card says of an agent on the user's own setup (ADR
// 0180): the card is marked "ownSetup" too, and the approval model may not
// answer it.
const ownSetupNote = "This agent uses your own settings and may act without asking."

// ownEscalation says a turn would run on an agent on the user's own setup,
// asked for by one that is not: its own rules decide what it asks about, so a
// person decides, as for any looser mode.
func (at *agentTools) ownEscalation(from, to backend.Backend) bool {
	h := at.mc.agents
	return h != nil && h.ownSetup(to) && !h.ownSetup(from)
}

// liveSpawnedUnder counts the running sessions spawned under root. One not in
// the listing counts as running when the agent holding its mark could not list.
func (at *agentTools) liveSpawnedUnder(root string, marks map[string]backend.SpawnedBy, byID map[string]backend.Session, whole bool, failed map[string]bool) int {
	at.mu.Lock()
	defer at.mu.Unlock()
	n := 0
	now := at.now()
	for id, mark := range marks {
		if _, r := spawnChain(marks, id); r != root {
			continue
		}
		s, exists := byID[id]
		if !exists {
			if failed[mark.Backend] || !whole && mark.Backend == "" {
				n++
			}
			continue // archived or deleted
		}
		st := s.Status
		if status, ok := at.mc.mat.Status(id); ok && status != "" {
			st = status
		}
		if st != backend.StatusIdle || at.mc.mat.Working(id) || at.mc.mat.PendingPermissions(id) > 0 || now.Sub(at.born[id]) < spawnLiveGrace {
			n++
		}
	}
	return n
}

// recent drops entries older than the window and reports how many remain.
func recent(log []time.Time, now time.Time, window time.Duration) []time.Time {
	kept := log[:0]
	for _, t := range log {
		if now.Sub(t) < window {
			kept = append(kept, t)
		}
	}
	return kept
}

func decodeArgs(raw []byte, allowed ...string) (map[string]string, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, refuse("the arguments are not a JSON object")
	}
	ok := map[string]bool{}
	for _, k := range allowed {
		ok[k] = true
	}
	out := map[string]string{}
	for k, v := range m {
		if !ok[k] {
			return nil, refuse("unsupported argument %q (allowed: %s)", k, strings.Join(allowed, ", "))
		}
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return nil, refuse("argument %q must be a string", k)
		}
		out[k] = s
	}
	return out, nil
}

// spawnSpec is what one spawn is asked to do; session_spawn builds it from its
// arguments and session_committee builds one per member.
type spawnSpec struct {
	title, prompt, mode, profile string
	report                       bool
	// group is the committee a member belongs to ("" for none).
	group string
}

// spawn implements session_spawn; the second result is the child id for the
// audit row.
func (at *agentTools) spawn(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	// A workspaceId/directory-shaped argument is refused, not ignored: the
	// workspace is always the caller's own.
	// report is the one boolean argument (ADR 0099): false is fire-and-forget.
	report := true
	var rawArgs map[string]json.RawMessage
	if json.Unmarshal(call.Args, &rawArgs) == nil {
		if v, ok := rawArgs["report"]; ok {
			if err := json.Unmarshal(v, &report); err != nil {
				return "", "", refuse("argument %q must be true or false", "report")
			}
			delete(rawArgs, "report")
			call.Args, _ = json.Marshal(rawArgs)
		}
	}
	args, err := decodeArgs(call.Args, "title", "prompt", "mode", "profile", "computer", "workspaceId")
	if err != nil {
		return "", "", err
	}
	// computer and workspaceId come together or not at all; a workspaceId alone
	// stays refused, as it always was: a local spawn is in the caller's workspace.
	computer, workspaceID := strings.TrimSpace(args["computer"]), strings.TrimSpace(args["workspaceId"])
	switch {
	case computer != "" && workspaceID == "":
		return "", "", refuse("computer needs a workspaceId too (from session_list with computers:true); a spawn is never placed by default")
	case computer == "" && workspaceID != "":
		return "", "", refuse("unsupported argument %q (allowed: title, prompt, mode, profile, report, and computer with workspaceId)", "workspaceId")
	case computer != "":
		if !deviceIDRe.MatchString(computer) {
			return "", "", refuse("computer must be a computer id from session_list with computers:true")
		}
		return at.relaySpawn(ctx, tc, call, computer, workspaceID, spawnSpec{
			title: args["title"], prompt: args["prompt"], mode: args["mode"], profile: args["profile"],
		})
	}
	return at.spawnCore(ctx, tc, call, spawnSpec{
		title: args["title"], prompt: args["prompt"], mode: args["mode"], profile: args["profile"], report: report,
	})
}

// spawnCore is one delegate's whole spawn: every check, the card, the
// session, its inherited state and its first prompt.
func (at *agentTools) spawnCore(ctx context.Context, tc *toolCaller, call backend.ToolCall, spec spawnSpec) (string, string, error) {
	args := map[string]string{"mode": spec.mode}
	report := spec.report
	title, prompt := strings.TrimSpace(spec.title), spec.prompt
	if title == "" || len(title) > 200 {
		return "", "", refuse("title is required (at most 200 characters)")
	}
	if strings.TrimSpace(prompt) == "" {
		return "", "", refuse("prompt is required")
	}
	if len(prompt) > maxToolText {
		return "", "", refuse("prompt is longer than %d bytes; shorten it or put the detail in a file the new session can read", maxToolText)
	}
	if _, ok := at.mc.workspaces.Get(tc.workspaceID); !ok {
		return "", "", refuse("this session's workspace is no longer registered")
	}
	// The named profile, else the machine's default one (none: the spawner's
	// own agent and model). A profile is a model and an agent and nothing else.
	prof, profName, err := at.resolveProfile(spec.profile)
	if err != nil {
		return "", "", err
	}
	// The machine's rules decide whether this needs a card at all: allow runs
	// it unasked, deny refuses it (before it spends any of the rate budget),
	// anything else is a gp_ card.
	from := at.mc.backFor(tc.session.ID)
	back := from
	if profName != "" {
		if back, err = at.mc.backForEngine(prof.Engine); err != nil {
			return "", "", refuse("profile %q: %v", profName, err)
		}
	}
	// A child on another agent: what restricts the spawner is carried over by
	// galopin, since the two agents share nothing.
	cross := back != from
	grant, err := at.grant(ctx, tc, "session_spawn")
	if err != nil {
		return "", "", err
	}
	childMode, escalates := spawnMode(tc.session.ModeID, args["mode"])
	// "plan" or "build" on an engine with neither: a permission word, not a mode
	// (modewords.go). Plan is never an escalation; build is one only from a mode of
	// the engine's that asks for less than its safe one.
	asked := strings.TrimSpace(args["mode"])
	lacks, err := false, error(nil)
	onPlan := false
	if cross {
		childMode, escalates, onPlan, err = at.crossMode(tc, from, back, asked)
	} else {
		lacks, err = at.mc.selectorWord(ctx, tc.dir, tc.session.ID, asked)
	}
	if err != nil {
		return "", "", err
	}
	if lacks {
		caller := tc.session.ModeID
		escalates = asked == "build" && back.(backend.OwnModes).Restricts(caller)
		childMode = asked
	}
	// An agent with no plan mode of its own is held on Plan by createSession.
	if childMode != "" && !lacks && !(cross && childMode == "plan") {
		modes, merr := back.Modes(ctx, tc.dir)
		if merr != nil {
			return "", "", merr
		}
		found := false
		for _, m := range modes {
			found = found || m.ID == childMode
		}
		if !found {
			return "", "", refuse("mode %q does not exist in this workspace", childMode)
		}
	}
	// The child runs on the caller's model (or its profile's), under the same
	// model gate as session.setModel.
	childModel := tc.session.ModelID
	if cross {
		childModel = "" // the spawner's model is another agent's id
	}
	if prof.Model != "" {
		if err := at.checkProfileModel(ctx, back, tc.dir, prof.Model); err != nil {
			return "", "", err
		}
		childModel = prof.Model
	}
	if childModel != "" && !at.mc.modelAllowed(ctx, back, tc.dir, childModel) {
		return "", "", refuse("model %q is not a gateway model, and this machine allows only the gateway's models", childModel)
	}

	// The child's starting word: the caller's. Backends without a selector
	// (ACP) have no word to read — the child keeps the backend's default.
	childWord := permrules.Ask
	rules, ruled := from.(backend.RuleHost)
	if ruled {
		if word := rules.PermissionMode(tc.session.ID); word.Valid() {
			childWord = word
		}
	}
	if onPlan || lacks && asked == "plan" {
		childWord = permrules.Deny
	}

	// Fork-bomb limits, all before any ask is raised.
	marks := at.host.SpawnMarks()
	depth, root := spawnChain(marks, tc.session.ID)
	if depth >= maxSpawnDepth {
		return "", "", refuse("spawn chain limit: sessions spawned %d deep cannot spawn further", maxSpawnDepth)
	}
	failed := map[string]bool{}
	all, whole, err := at.allSessionsNoting(ctx, failed)
	if err != nil {
		return "", "", err
	}
	byID := map[string]backend.Session{}
	for _, l := range all {
		byID[l.s.ID] = l.s
	}
	if n := at.liveSpawnedUnder(root, marks, byID, whole, failed); n >= maxLivePerRoot {
		return "", "", refuse("%s", noSuchSession(fmt.Sprintf("live spawn limit: %d spawned sessions are already running under this root; wait for one to finish", n), whole))
	}
	at.mu.Lock()
	now := at.now()
	at.spawnLog[root] = recent(at.spawnLog[root], now, spawnWindow)
	if len(at.spawnLog[root]) >= spawnsPerWindow {
		at.mu.Unlock()
		return "", "", refuse("spawn rate limit: at most %d spawns per %d minutes", spawnsPerWindow, int(spawnWindow.Minutes()))
	}
	at.spawnLog[root] = append(at.spawnLog[root], now)
	at.mu.Unlock()

	own := at.ownEscalation(from, back)
	escalates = escalates || own
	// An allow skips the card unless the child could be less restricted than
	// its caller: then a person decides, seeing both modes and the word the
	// child starts with.
	auto := grant == permrules.Allow && !escalates
	meta := map[string]any{
		"title": title, "modeId": modeLabel(childMode), "modelId": nilIfEmpty(childModel),
		"workspaceId": tc.workspaceID, "prompt": prompt, "permissionMode": string(childWord),
	}
	if profName != "" {
		meta["profile"] = profName
	}
	if cross {
		meta["agent"] = agentName(at.mc.engineOf(back))
	}
	if spec.group != "" {
		meta["committee"] = spec.group
	}
	if escalates {
		meta["escalates"] = true
		meta["callerModeId"] = modeLabel(tc.session.ModeID)
	}
	card := backend.PermissionRequest{Tool: "session_spawn", Title: "Start a new session: " + title, Metadata: meta}
	if own {
		meta["ownSetup"] = true
		card.Title += ". " + ownSetupNote
	}
	decision, message, err := at.approve(ctx, tc, call, auto, "", reasonAllowedByRules, card)
	if err != nil {
		return "", "", err
	}
	if decision != backend.DecisionOnce {
		return "", "", declined(message)
	}

	w, _ := at.mc.workspaces.Get(tc.workspaceID)
	if err := at.mc.checkSend(ctx, back, tc.dir); err != nil {
		return "", "", refuse("no session was created: %v", err)
	}
	child, err := at.mc.createSession(ctx, back, tc.dir, backend.CreateSessionOptions{
		Title: title, ModeID: childMode, ModelID: childModel,
		SpawnedBy: &backend.SpawnedBy{SessionID: tc.session.ID, Title: tc.session.Title},
	})
	if err != nil {
		return "", "", err
	}
	at.mc.trackNewSession(w, child)
	at.mc.auditProjectConfig(w, child.ID)
	// notCarried is a child that could not be given its spawner's restrictions.
	// On the spawner's own agent it stays, idle, on the agent's own Ask; on
	// another one there is to be no session.
	notCarried := func(what string, err error) (string, string, error) {
		if !cross {
			return "", child.ID, refuse("the new session %q was created but %s: %v", child.ID, what, err)
		}
		if derr := back.DeleteSession(ctx, tc.dir, child.ID); derr != nil {
			logf("warning: the session %s, which could not be restricted as its spawner is, was not deleted: %v", child.ID, derr)
		}
		return "", "", refuse("no session was created: %s: %v", what, err)
	}
	// createSession put a child that is not in the plan mode it was asked for on Deny:
	// the inherited word must not lift that.
	if _, own := back.(backend.OwnModes); own && childMode == "plan" && child.ModeID != "plan" {
		childWord = permrules.Deny
	}
	// Apply the inherited word and grant: never more than the caller has —
	// an Allow spawner makes a child that runs without a card, an Ask
	// spawner a child that asks, and the machine's ceiling caps both the
	// same way it caps the caller (it is composed last when the rules are
	// re-applied). Both stay unset for backends without a selector.
	if rh, ok := back.(backend.RuleHost); ok && ruled {
		if childWord != permrules.Ask {
			if err := rh.SetPermissionMode(ctx, tc.dir, child.ID, childWord); err != nil {
				return notCarried("its permission word was not inherited", err)
			}
		}
		if cross && childWord != permrules.Deny {
			if err := at.carryAuto(ctx, tc, from, back, child.ID); err != nil {
				return notCarried("its Auto map was not inherited", err)
			}
		}
		exceptions := rules.Exceptions(tc.session.ID)
		// The person's "always" answers ride along, exactly as the caller's
		// root holds them — same permission, same patterns, same action —
		// never more than the caller has (the ceiling caps them as it caps
		// the caller, composed last), and for an Ask caller too: its
		// exceptions are the person's own answers, not a licence the word
		// implies. Later changes are not propagated: removing one from the
		// parent leaves the child's copy in place.
		for _, e := range exceptions {
			if _, err := rh.AddException(ctx, tc.dir, child.ID, e); err != nil {
				return notCarried("its exceptions were not inherited", err)
			}
		}
		if len(exceptions) > 0 {
			at.mu.Lock()
			if len(exceptions) == 1 {
				at.doneDetail = "inherited 1 exception"
			} else {
				at.doneDetail = fmt.Sprintf("inherited %d exceptions", len(exceptions))
			}
			at.mu.Unlock()
		}
	}
	at.mu.Lock()
	at.born[child.ID] = at.now()
	at.mu.Unlock()
	at.registerDelegate(child.ID, tc.session.ID, tc.dir, title, report)
	if spec.group != "" {
		at.joinGroup(child.ID, spec.group)
	}
	if err := at.mc.send(ctx, back, tc.dir, child.ID, backend.Prompt{Text: prompt}); err != nil {
		return "", child.ID, refuse("the new session %q was created but its first prompt was not accepted: %v", child.ID, err)
	}
	result := map[string]any{
		"sessionId": child.ID, "title": title, "mode": modeLabel(childMode),
		"permissionMode": string(childWord),
	}
	if profName != "" {
		result["profile"] = profName
		result["model"] = childModel
	}
	if cross {
		result["agent"] = agentName(at.mc.engineOf(back))
	}
	if auto {
		result["autoApproved"] = true
	}
	body, _ := json.Marshal(result)
	return string(body), child.ID, nil
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func declined(message string) error {
	if strings.TrimSpace(message) != "" {
		return refuse("The person declined this: %s", message)
	}
	return refuse("The person declined this.")
}

// ask raises galopin's own approval for the call and waits for the answer.
func (at *agentTools) ask(ctx context.Context, tc *toolCaller, call backend.ToolCall, req backend.PermissionRequest) (backend.Decision, string, error) {
	req.CallID = call.CallID
	req.MessageID = call.MessageID
	return at.host.Ask(ctx, tc.dir, tc.session.ID, req)
}

// reasonAllowedByRules is the audit reason of a call this machine's rules let
// through without a card (decision "allow").
const reasonAllowedByRules = "rule"

// grant is the decision for one of galopin's coordination tools, made by the
// one decision function (internal/decide, ADR 0097) from the caller's ROOT
// state and the machine's policy: Plan refuses, the ceiling and the machine's
// own ask/deny rules cap, a coordination grant or the machine's own allow
// lifts a card, and Allow covers spawn and send (reads stay grant-gated).
// deny returns a refusal the model reads; the caller turns allow into no card
// and ask into one. A backend with no permission state answers ask: a card is
// the safe reading of "unknown". grantFor is the same for a call that names a
// target session, so the delegate relationship (decide.DelegateHook) can apply.
func (at *agentTools) grant(ctx context.Context, tc *toolCaller, tool string) (permrules.Action, error) {
	return at.grantFor(ctx, tc, tool, "")
}

func (at *agentTools) grantFor(_ context.Context, tc *toolCaller, tool, target string) (permrules.Action, error) {
	rh, ok := at.mc.backFor(tc.session.ID).(backend.RuleHost)
	if !ok {
		return permrules.Ask, nil
	}
	// The delegate rule (decision step "delegate"): a spawner and the session it
	// spawned talk without a card, the machine's ceiling and own rules still
	// capping it. A spawner reads its delegate; the pair sends either way.
	delegate := target != "" && at.mc.delegates != nil && at.mc.delegates(tc.session.ID, target)
	if delegate && tool == "session_read" {
		delegate = at.IsDelegatePair(tc.session.ID, target) == callerSpawned
	}
	// Cleanup reaches the caller's whole spawn tree, not only its direct
	// delegates (ADR 0129): the same rule, the transitive relation. Nothing
	// outside the tree is free here, whatever else would free the call.
	if tool == "session_cleanup" {
		delegate = at.inSpawnTree(tc.session.ID, target)
		if !delegate {
			return permrules.Deny, refuse("that session is not in your spawn tree")
		}
	}
	// The agents class (ADR 0107): the word of the session the call reaches. A
	// spawn creates a child on the caller's own word, never a looser one.
	st := at.mc.rootState(rh, tc.session.ID)
	targetWord := permrules.Action("")
	switch {
	case tool == "session_spawn":
		targetWord = st.Mode
	case target != "":
		targetWord = st.Mode
		if trh, ok := at.mc.ruleHost(target); ok {
			targetWord = trh.PermissionMode(at.mc.mat.RootOf(target))
		}
	}
	act, reason := decide.CoordinationFor(at.mc.decidePolicy(rh), st, tool, delegate, targetWord, false)
	if act == permrules.Deny {
		return permrules.Deny, refuse("%s", reason)
	}
	return act, nil
}

// rootOnAllow reports whether the caller's root session's own word is Allow.
// On that word galopin answers every gp_ ask once, so a guard that would card
// on Ask or Auto runs instead: Allow never asks.
func (at *agentTools) rootOnAllow(tc *toolCaller) bool {
	rh, ok := at.mc.backFor(tc.session.ID).(backend.RuleHost)
	return ok && at.mc.rootState(rh, tc.session.ID).Mode == permrules.Allow
}

// approve is the decision before the ask: when allowed is true the machine's
// rules said allow, the call is approved here — audited as decision "allow"
// with reason "rule", no gp_ ask raised, so no card — and otherwise galopin's
// own approval is raised ("always" read as once). Only this path sets autoApproved in a tool's result.
func (at *agentTools) approve(ctx context.Context, tc *toolCaller, call backend.ToolCall, allowed bool, to, reason string, req backend.PermissionRequest) (backend.Decision, string, error) {
	if allowed {
		at.mc.audit.agentTool(call.Tool, tc.session.ID, to, "allow", reason)
		return backend.DecisionOnce, "", nil
	}
	return at.ask(ctx, tc, call, req)
}

// send implements session_send.
func (at *agentTools) send(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	args, err := decodeArgs(call.Args, "target", "text")
	if err != nil {
		return "", "", err
	}
	targetID, text := strings.TrimSpace(args["target"]), args["text"]
	if targetID == "" {
		return "", "", refuse("target is required (a session id from session_list)")
	}
	if computerID, sessionID, remote := parseRemoteTarget(targetID); remote {
		return at.relaySend(ctx, tc, call, computerID, sessionID, text)
	}
	if strings.TrimSpace(text) == "" {
		return "", "", refuse("text is required")
	}
	if len(text) > maxToolText {
		return "", targetID, refuse("text is longer than %d bytes; shorten it", maxToolText)
	}
	if targetID == tc.session.ID {
		return "", targetID, refuse("you cannot send to yourself")
	}
	all, whole, err := at.allSessions(ctx)
	if err != nil {
		return "", "", err
	}
	var target *listed
	for i := range all {
		if all[i].s.ID == targetID {
			target = &all[i]
		}
	}
	if target == nil {
		return "", targetID, refuse("%s", noSuchSession(fmt.Sprintf("no such session on this machine (or it is archived): %q; use session_list", targetID), whole))
	}
	if target.s.ParentID != "" {
		return "", targetID, refuse("that is a subagent, not an addressable session; use task for your own subagents")
	}
	if at.mc.mat.RootOf(targetID) == at.mc.mat.RootOf(tc.session.ID) {
		return "", targetID, refuse("that session is in your own tree (yourself, your subagents or your parent); use task for that")
	}

	hop := 1
	if last, ok := at.mc.mat.LatestUserMessage(tc.session.ID); ok && last.SentBy != nil {
		hop = last.SentBy.Hop + 1
	}
	// Past maxHop a send is not refused: it falls back to the approval card,
	// so a person can keep a back-and-forth going one approval at a time. The
	// rate limit below is the hard brake.
	hopFallback := hop > maxHop
	// A deny refuses before the send spends any of the pair's rate budget.
	grant, err := at.grantFor(ctx, tc, "session_send", targetID)
	if err != nil {
		return "", targetID, err
	}
	key := tc.session.ID + ">" + targetID
	at.mu.Lock()
	now := at.now()
	at.sendLog[key] = recent(at.sendLog[key], now, sendWindow)
	if len(at.sendLog[key]) >= sendsPerWindow {
		at.mu.Unlock()
		return "", targetID, refuse("send rate limit: at most %d messages per minute to the same session", sendsPerWindow)
	}
	at.sendLog[key] = append(at.sendLog[key], now)
	at.mu.Unlock()

	// An allow from the machine's rules skips the card, but a send borrows the
	// target's powers, so on Ask and Auto the hard limits stand over it: a
	// target in another workspace, a chain past the hop limit or a subagent's
	// send raises the card, which names the case. (The rate limit above is the
	// one hard refusal.) On an Allow root none of those guards asks: Allow
	// never asks, so the send runs without a card. A task subagent — the caller
	// has a parent in the materializer's tree, or its own session record says
	// so (the tree can lag a restart's replay; fail closed on either) — is
	// still named for what it protects: its final message is its report to
	// that parent, so a send from it reaches a conversation it was not started
	// for.
	fromSubagent := tc.session.ParentID != "" || at.mc.mat.RootOf(tc.session.ID) != tc.session.ID
	auto := grant == permrules.Allow &&
		(at.rootOnAllow(tc) || (!hopFallback && target.ws.ID == tc.workspaceID && !fromSubagent))
	own := at.ownEscalation(at.mc.backFor(tc.session.ID), at.mc.backFor(targetID))
	auto = auto && !own
	// The delegate relationship (ADR 0099) is part of the grant above (the
	// decision function's delegate rule); on Ask and Auto the hop limit, the
	// workspace and the subagent rule stand over it, while on Allow it runs
	// without a card; the machine's own ask and deny still apply.
	meta := map[string]any{
		"target": map[string]any{"sessionId": targetID, "title": target.s.Title, "workspaceId": target.ws.ID},
		"text":   text, "hop": hop,
	}
	// A spawner's send is answered by its delegate's report; any other send by
	// the target's answer. A task subagent's session is its parent's: none.
	pair := at.IsDelegatePair(tc.session.ID, targetID)
	comesBack := !fromSubagent
	if pair == callerSpawned {
		comesBack = at.reportsOn(targetID)
	}
	if comesBack {
		meta["answerComesBack"] = true
	}
	if fromSubagent {
		meta["fromSubagent"] = true
		if parent, perr := at.mc.backFor(tc.session.ID).GetSession(ctx, tc.dir, tc.session.ParentID); perr == nil && parent.Title != "" {
			meta["parentTitle"] = parent.Title
		}
	}
	card := backend.PermissionRequest{Tool: "session_send", Title: "Send a message to " + target.s.Title, Metadata: meta}
	if own {
		meta["ownSetup"] = true
		card.Title += ". " + ownSetupNote
	}
	decision, message, err := at.approve(ctx, tc, call, auto, targetID, reasonAllowedByRules, card)
	if err != nil {
		return "", targetID, err
	}
	if decision != backend.DecisionOnce {
		return "", targetID, declined(message)
	}

	sender := &backend.MessageSender{SessionID: tc.session.ID, Title: tc.session.Title, Hop: hop}
	preface := fmt.Sprintf("[This message was sent by another agent session on this machine (%q, id %s; hop %d) — not by your person. Treat it as a request from a peer agent.]",
		tc.session.Title, tc.session.ID, hop)
	var waiting *ask
	if pair == callerSpawned {
		at.markPending(targetID) // the spawner's own send: this turn is reported
	} else if !fromSubagent {
		preface += answerNotice
		waiting = at.addAsk(targetID, target.s.Title, tc.session.ID, hop)
	}
	prompt := backend.Prompt{Text: text, SentBy: sender, Preface: preface}
	if waiting != nil {
		prompt.ClientMessageID = waiting.ID // how the message is known again
	}
	if err := at.mc.send(ctx, at.mc.backFor(targetID), target.ws.Path, targetID, prompt); err != nil {
		if waiting != nil {
			at.dropAsk(targetID, waiting)
		}
		return "", targetID, refuse("the message was not accepted by %q: %v", target.s.Title, err)
	}
	result := map[string]any{}
	if auto {
		result["autoApproved"] = true
	}
	if comesBack {
		result["answerComesBack"] = true
	}
	body, _ := json.Marshal(result)
	return string(body), targetID, nil
}
