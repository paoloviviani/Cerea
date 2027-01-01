package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"galopin/internal/backend"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/browserstage"
	"galopin/internal/checkout"
	"galopin/internal/decide"
	"galopin/internal/files"
	"galopin/internal/filesconn"
	"galopin/internal/link"
	"galopin/internal/mcpconn"
	"galopin/internal/permrules"
	"galopin/internal/policy"
	"galopin/internal/sessions"
	"galopin/internal/terminal"
	"galopin/internal/transfer"
	"galopin/internal/turnchanges"
	"galopin/internal/workspaces"
)

// machine ties every internal package together into the one thing the
// link's Handler needs: given an op and its args, do the corresponding
// thing to the workspace registry, the session materializer or the
// backend, and return a result link can marshal into a res frame.
type machine struct {
	// modelReads are the readings of the agents' models (models_refresh.go).
	modelReads modelReads
	// activity is touched by acting ops and live events (activity.go); nil is a no-op.
	activity *activityTouch
	// uploadMeta remembers what each chunked upload is for (workspace, folder,
	// path), so the commit can audit it.
	uploadMeta sync.Map
	// stager holds the files Cerea stages for the browser's file fields (browser.stage); nil
	// until AttachBrowserStage.
	stager *browserstage.Stager
	// sharedFiles is the cerea-files connector: the rules for what counts as a shared file.
	sharedFiles *filesconn.Server
	// credsPath is this pairing's credential file, when run set it.
	credsPath  string
	workspaces *workspaces.Registry
	// engines is the agents this galopin runs; a session's ops go to its own (backFor).
	engines *engineSet
	mat     *sessions.Materializer
	pol     policy.Policy
	// live is the permission part of the policy as it stands now (it can only
	// tighten while the agent runs); the materializer reads the same one.
	live *policy.Live
	// protected is galopin's own paths and the credential stores (decide.Protected).
	protected decide.Protected
	// ownPaths is galopin's own folders and files (own_paths.go), which no
	// file op changes.
	ownPaths []string
	files    *files.Service
	// modelFiles is the same confinement with the built-in secret list too, for the
	// paths where a file reaches a model the user did not choose it for.
	modelFiles *files.Service
	// xfer is the client of Cerea's ticketed transfer endpoint (files_transfer.go); nil until
	// AttachTransfer.
	xfer      *transfer.Client
	watcher   *files.Watcher
	terminals *terminal.Manager
	// turnRec records each turn's workspace snapshots for session.changes
	// (changes_dispatch.go); made on first use.
	turnsOnce sync.Once
	turnRec   *turnchanges.Tracker

	mu                 sync.Mutex
	sessionWorkspaceID map[string]string // sessionID -> workspace registry id
	channelTerminal    map[string]string // terminal.attach channel -> terminal id, for inbound binary routing

	// lnk delivers terminal output/notice frames once the link is up. It is
	// nil until AttachLink runs (run.go, after both are constructed —
	// machine.Handle only ever gets called once the link has paired, so by
	// then it is always set) and in tests that never call AttachLink, in
	// which case terminal output/notices are simply dropped.
	lnk *link.Link
	// audit is galopin's local, tamper-resistant record (PROTOCOL.md §9.3):
	// terminal open/close and policy refusals, never content. Nil-safe.
	audit *auditLogger
	// delegates is the delegate rule's predicate (decision step 4): whether
	// caller and target are a spawner and the session it spawned. The delegation
	// work installs it; nil means false.
	delegates decide.DelegateHook
	// layersFn replaces the live policy's layers for decisions (tests that
	// change the machine's rules and ceiling while it runs); nil in production.
	layersFn func() permrules.Layers
	// treeMu guards treeBusy: the sessions whose place in the tree is being
	// learned (permissions_tree.go); treeWait bounds that, zero meaning the
	// default.
	treeMu   sync.Mutex
	treeBusy map[string]chan struct{}
	treeWait time.Duration
	// agentTools is the agent-coordination tools' state (agenttools.go); nil
	// when the backend has none.
	agentTools *agentTools
	// mcp is the machine's local MCP connectors (mcp_connectors.go); nil in
	// tests that have none.
	mcp *mcpconn.Hub
	// mcpIdle overrides the connector idle timeout (zero: the default); tests.
	mcpIdle time.Duration
	// upgradeSelf runs `galopin upgrade --yes` for machine.upgrade (upgrade_inplace.go); nil
	// in tests that do not exercise it. upgradeCaps replaces the live capability check (tests).
	upgradeSelf func(ctx context.Context) error
	// policyPath is policy.json, re-read by machine.upgrade (a deny-only merge with pol).
	policyPath  string
	upgradeCaps func() link.UpgradeInfo
	// gateway is how the gateway tools (transcribe, extract_document) reach the
	// gateway with the machine's own credential (agenttools_gateway.go); nil in
	// tests that have none.
	gateway gatewayCaller
	// agents is the state of the computer's agents, nil in tests that build a
	// machine around one backend.
	agents    *agentHost
	attaching sync.Mutex
	// ctx is the run's own, nil in tests.
	ctx       context.Context
	mcpSrv    *mcpGate
	wireUsage func(backend.Backend)
}

func newMachine(reg *workspaces.Registry, back backend.Backend, mat *sessions.Materializer, pol policy.Policy) *machine {
	mc := &machine{
		workspaces:         reg,
		engines:            enginesOf(back),
		mat:                mat,
		pol:                pol,
		live:               mat.Live(),
		files:              files.New(pol.EffectiveFileDeny()),
		modelFiles:         files.New(pol.ModelFileDeny()),
		terminals:          terminal.NewManager(nil),
		sessionWorkspaceID: map[string]string{},
		channelTerminal:    map[string]string{},
	}
	mc.files.Own, mc.modelFiles.Own = mc.ownIn, mc.protectedIn
	mc.watcher = files.NewWatcher(mc.files, mc.filesChanged)
	mc.installAgentTools()
	mc.installPermissions()
	return mc
}

// AttachLink wires the machine to its live link, once both exist (run.go
// constructs the link after the machine, since the link's Hello/Handler
// callbacks need the machine and the machine's terminal callbacks need the
// link). It also makes the machine link.BinaryHandler-compatible.
func (mc *machine) AttachLink(lnk *link.Link) { mc.lnk = lnk }

// AttachAudit wires the local audit log (run.go; nil in tests that don't
// need one).
func (mc *machine) AttachAudit(a *auditLogger) { mc.audit = a }

// AttachBrowserStage opens the staging folder (<state dir>/browser/playwright-out/stage, 0700: inside
// the Playwright engine's output folder, the only place besides its working folder that it lets a
// model-named file be read from) for the files
// Cerea stages for the browser (PROTOCOL.md §10.7), removing what an earlier run left there.
func (mc *machine) AttachBrowserStage(stateDir string) error {
	st, err := browserstage.New(filepath.Join(stateDir, "browser", "playwright-out", "stage"))
	if err != nil {
		return err
	}
	mc.stager = st
	return nil
}

// AttachActivity wires the activity file a hosted environment's manager reads (activity.go).
func (mc *machine) AttachActivity(dir string) { mc.activity = newActivityTouch(dir) }

// AttachReportState persists the delegate report-back state under dir.
func (mc *machine) AttachReportState(dir string) {
	if mc.agentTools != nil {
		mc.agentTools.attachState(dir)
		mc.agentTools.resumeGroups()
	}
}

// HandleBinary implements link.BinaryHandler: routes an inbound term.input
// or term.ack frame to whichever terminal owns channel (PROTOCOL.md §9.2).
// A channel with no known terminal (already detached, or never attached —
// a stale frame from a reconnect race) is silently dropped, same as an
// unknown op would be refused loudly; a transport-level frame has no `res`
// to answer, so there is nothing to refuse into.
func (mc *machine) HandleBinary(kind byte, channel string, offset uint64, payload []byte) {
	mc.mu.Lock()
	termID, ok := mc.channelTerminal[channel]
	mc.mu.Unlock()
	if !ok {
		return
	}
	t, err := mc.terminals.Get(termID)
	if err != nil {
		return
	}
	switch kind {
	case link.BinTermInput:
		_, _ = t.Write(payload)
	case link.BinTermAck:
		_ = t.Ack(channel, offset)
	}
}

func opErrf(code, format string, args ...any) *link.OpError {
	return &link.OpError{Code: code, Message: fmt.Sprintf(format, args...)}
}

func notFound(what string) *link.OpError  { return opErrf("not_found", "%s not found", what) }
func invalidArgs(err error) *link.OpError { return opErrf("invalid", "bad arguments: %v", err) }

// sessionGone is a session that was here and is not any more. The reason tells
// this from an id galopin does not track, which may only mean it has not
// listed it yet.
func sessionGone() *link.OpError {
	gone := notFound("session")
	gone.Details = map[string]any{"reason": "session_gone"}
	return gone
}

// backendErr wraps a backend's error. A sentinel the backend returns for a
// caller-addressable state problem — a prompt on a session that is already
// mid-turn — is the caller's mistake, not the backend's: it answers with
// the invalid code every other invalid-state refusal uses, not "backend".
func backendErr(err error) *link.OpError {
	var refused *turnRefusal
	if errors.As(err, &refused) {
		return &link.OpError{Code: refused.code, Message: refused.message, Details: refused.details}
	}
	var elsewhere *backend.OpenElsewhereError
	if errors.As(err, &elsewhere) {
		return &link.OpError{Code: "open_elsewhere", Message: elsewhere.Error(), Details: map[string]any{"force": elsewhere.Force, "agent": elsewhere.Agent}}
	}
	if errors.Is(err, backend.ErrNoPlan) {
		return opErrf("unsupported", "%v", err)
	}
	if errors.Is(err, backend.ErrSessionBusy) {
		return opErrf("invalid", "%v", err)
	}
	if errors.Is(err, backend.ErrSessionNotFound) {
		return sessionGone()
	}
	return opErrf("backend", "%v", err)
}

// trackNewSession is trackSession for a session the engine has just created,
// whose id may be a deleted session's: one that vanished outside galopin still
// has its delegate and turn records, which go as for a user's delete.
func (mc *machine) trackNewSession(w workspaces.Workspace, s backend.Session) {
	if at := mc.agentTools; at != nil {
		rs := at.reports
		rs.mu.Lock()
		rec := rs.Delegates[s.ID]
		rs.mu.Unlock()
		at.forgetDeleted(s.ID, rec)
		mc.turns().Forget(s.ID)
	}
	mc.mat.TrackNew(w.Path, s)
	mc.trackSession(w, s)
}

// trackSession records sessionID's workspace both in the materializer
// (which needs the directory) and here (which needs the registry's own
// opaque workspace id, since a Backend only ever knows a directory).
func (mc *machine) trackSession(w workspaces.Workspace, s backend.Session) {
	mc.mat.Track(w.Path, s)
	mc.mu.Lock()
	mc.sessionWorkspaceID[s.ID] = w.ID
	mc.mu.Unlock()
}

func (mc *machine) resolveSession(sessionID string) (dir, workspaceID string, operr *link.OpError) {
	dir, ok := mc.mat.WorkspaceDir(sessionID)
	if !ok {
		return "", "", notFound("session")
	}
	mc.mu.Lock()
	workspaceID = mc.sessionWorkspaceID[sessionID]
	mc.mu.Unlock()
	return dir, workspaceID, nil
}

// enrich fills in the fields only this process's own state can supply — a
// Backend has no notion of workspace registry ids, pending permissions or
// the permission selector. A single-session enrichment; a listing enriches many
// sessions at once through enrichAll instead, which shares one
// ChildSummaries pass across all of them rather than paying its O(tracked
// sessions) cost per session.
func (mc *machine) enrich(s backend.Session, workspaceID string) backend.Session {
	s.WorkspaceID = workspaceID
	s.PendingPermissions = mc.mat.PendingPermissions(s.ID)
	s.PermissionMode = mc.permissionMode(s.ID)
	s.AutoClasses = mc.autoClasses(s.ID)
	s.StaleDeny = mc.staleDeny(s.ID)
	s.StalePolicy = mc.stalePolicy(s.ID)
	s.RootID = mc.mat.RootOf(s.ID)
	s.ChildSummary = mc.mat.ChildSummary(s.ID)
	s.Background = mc.mat.Background(s.ID)
	if status, ok := mc.mat.Status(s.ID); ok && status != "" {
		s.Status = status
	}
	s.Cancelled = mc.cancelled(s)
	return s
}

// cancelled: a subagent idle after a turn a Stop cut short (the panel draws it
// as cancelled, not finished).
func (mc *machine) cancelled(s backend.Session) bool {
	return s.ParentID != "" && s.Status == backend.StatusIdle && mc.mat.LastTurnAborted(s.ID)
}

// enrichAll enriches every session in sessions, sharing one
// mc.mat.ChildSummaries() pass instead of calling ChildSummary per session
// (each of which rescans every tracked session on its own — O(N²) over a
// listing of N).
func (mc *machine) enrichAll(sessions []backend.Session, workspaceIDs []string) []backend.Session {
	summaries := mc.mat.ChildSummaries()
	out := make([]backend.Session, len(sessions))
	for i, s := range sessions {
		s.WorkspaceID = workspaceIDs[i]
		s.PendingPermissions = mc.mat.PendingPermissions(s.ID)
		s.PermissionMode = mc.permissionMode(s.ID)
		s.AutoClasses = mc.autoClasses(s.ID)
		s.StaleDeny = mc.staleDeny(s.ID)
		s.StalePolicy = mc.stalePolicy(s.ID)
		s.RootID = mc.mat.RootOf(s.ID)
		s.ChildSummary = summaries[s.ID]
		s.Background = mc.mat.Background(s.ID)
		if status, ok := mc.mat.Status(s.ID); ok && status != "" {
			s.Status = status
		}
		s.Cancelled = mc.cancelled(s)
		out[i] = s
	}
	return out
}

// Handle implements link.Handler: PROTOCOL.md §6's whole op table.
func (mc *machine) Handle(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	// A connectors-only machine (galopin run --connectors-only) has no backend:
	// everything but the connector ops is unsupported there.
	// (A computer still looking for its agent says what it found.)
	if mc.defaultBack() == nil && !(op == "agents.list" && mc.agents != nil) && !strings.HasPrefix(op, "mcp.") && !strings.HasPrefix(op, "browser.") && op != "machine.upgrade" {
		return nil, opErrf("unsupported", "this machine only serves connectors: %s needs a coding agent", op)
	}
	if opIsActivity(op) {
		mc.activity.touch()
	}
	switch op {
	case "mcp.list", "mcp.open", "mcp.close", "mcp.login", "mcp.loginComplete":
		return mc.opMcp(ctx, op, args)
	case "browser.stage", "browser.stageShared", "browser.unstage":
		return mc.opBrowserStage(op, args)
	case "files.list", "files.stat", "files.read", "files.status", "files.download":
		return mc.opFiles(ctx, op, args)
	case "files.find", "files.grep", "files.watch", "files.unwatch":
		return mc.opFilesSearch(ctx, op, args)
	case "files.push", "files.pull":
		return mc.opFilesTransfer(ctx, op, args)
	case "files.write":
		return mc.opFilesWrite(args)
	case "files.delete":
		return mc.opFilesDelete(args)
	case "git.status", "git.diff", "git.stage", "git.unstage", "git.commit", "git.branch":
		return mc.opGit(ctx, op, args)
	case "files.upload.begin", "files.upload.chunk", "files.upload.commit", "files.upload.abort":
		return mc.opFilesUpload(op, args)
	case "files.zip.begin", "files.zip.read", "files.zip.abort":
		return mc.opFilesZip(op, args)
	case "terminal.list", "terminal.open", "terminal.attach", "terminal.detach", "terminal.resize", "terminal.rename", "terminal.close":
		return mc.opTerminal(ctx, op, args)
	case "coord.list", "coord.read", "coord.send", "coord.spawn":
		return mc.opCoord(ctx, op, args)
	case "workspace.list":
		return mc.opWorkspaceList()
	case "workspace.suggest":
		return mc.opWorkspaceSuggest(args)
	case "workspace.create":
		return mc.opWorkspaceCreate(ctx, args)
	case "workspace.rename":
		return mc.opWorkspaceRename(args)
	case "workspace.archive":
		return mc.opWorkspaceArchive(ctx, args)

	case "agents.list":
		return mc.opAgentsList()
	case "agents.setDefault":
		return mc.opAgentsSetDefault(args)
	case "agents.setSetup":
		return mc.opAgentsSetSetup(args)
	case "agents.tools":
		return mc.opAgentsTools(args)

	case "session.list":
		return mc.opSessionList(ctx, args)
	case "session.get":
		return mc.opSessionGet(ctx, args)
	case "session.create":
		return mc.opSessionCreate(ctx, args)
	case "session.prompt":
		return mc.opSessionPrompt(ctx, args)
	case "session.command":
		return mc.opSessionCommand(ctx, args)
	case "session.dequeue":
		return mc.opSessionDequeue(ctx, args)
	case "session.fork":
		return mc.opSessionFork(ctx, args)
	case "session.cancel":
		return mc.opSessionCancel(ctx, args)
	case "session.rename":
		return mc.opSessionRename(ctx, args)
	case "session.archive", "session.delete":
		return mc.opUserSessionDelete(ctx, args)
	case "session.setMode":
		return mc.opSessionSetMode(ctx, args)
	case "session.setModel":
		return mc.opSessionSetModel(ctx, args)
	case "session.setEffort":
		return mc.opSessionSetEffort(ctx, args)
	case "session.setAutoAccept", "session.setRules":
		// Retired for one release (the Deny / Ask / Allow selector replaced both),
		// then deleted.
		return nil, opErrf("unsupported", "%s is retired: use session.setPermissionMode (PROTOCOL.md §6 \"Permissions\")", op)
	case "session.sync":
		return mc.opSessionSync(ctx, args)
	case "session.history":
		return mc.opSessionHistory(ctx, args)
	case "session.diff":
		return mc.opSessionDiff(ctx, args)
	case "session.changes":
		return mc.opSessionChanges(ctx, args)
	case "session.children":
		return mc.opSessionChildren(ctx, args)
	case "session.revert":
		return mc.opSessionRevert(ctx, args)
	case "session.revertPreview":
		return mc.opSessionRevertPreview(ctx, args)
	case "session.unrevert":
		return mc.opSessionUnrevert(ctx, args)
	case "session.compact":
		return mc.opSessionCompact(ctx, args)
	case "session.attachment":
		return mc.opSessionAttachment(ctx, args)

	case "permission.reply":
		return mc.opPermissionReply(ctx, args)
	case "permission.rules":
		return mc.opPermissionRules(ctx, args)
	case "session.setPermissionMode":
		return mc.opSessionSetPermissionMode(ctx, args)
	case "permission.saved.remove":
		return mc.opPermissionSavedRemove(ctx, args)
	case "session.grantCoordination":
		return mc.opSessionGrantCoordination(ctx, args)

	case "question.reply":
		return mc.opQuestionReply(ctx, args)

	case "permissions.pending":
		return mc.opPermissionsPending(ctx)

	case "profiles.list":
		return mc.opProfilesList(ctx, args)
	case "profiles.set":
		return mc.opProfilesSet(ctx, args)

	case "machine.upgrade":
		return mc.opMachineUpgrade(ctx, args)

	case "backend.modes":
		return mc.opBackendModes(ctx, args)
	case "backend.models":
		return mc.opBackendModels(ctx, args)
	case "backend.commands":
		return mc.opBackendCommands(ctx, args)

	default:
		return nil, opErrf("unsupported", "unknown op %q", op)
	}
}

func (mc *machine) opWorkspaceList() (any, *link.OpError) {
	list := mc.workspaces.List(false)
	views := make([]workspaceView, len(list))
	for i, w := range list {
		views[i] = mc.workspaceView(w)
	}
	return map[string]any{"workspaces": orEmpty(views)}, nil
}

// workspaceView is a workspace as the listing shows it: on a machine that
// ignores project config, projectConfigIgnored says the repo carries some
// (an .opencode/ or opencode.json) so a missing command or agent reads as
// policy, not as a bug.
type workspaceView struct {
	workspaces.Workspace
	ProjectConfigIgnored bool `json:"projectConfigIgnored,omitempty"`
}

func (mc *machine) workspaceView(w workspaces.Workspace) workspaceView {
	return workspaceViewFor(mc.pol, w.Path, w)
}

func workspaceViewFor(pol policy.Policy, path string, ws ...workspaces.Workspace) workspaceView {
	v := workspaceView{ProjectConfigIgnored: !pol.ProjectConfigAllowed() && hasProjectConfig(path)}
	if len(ws) > 0 {
		v.Workspace = ws[0]
	}
	return v
}

// auditProjectConfig writes project_config.override_attempt when this
// machine loads project config and the workspace's own opencode.json sets a
// routing key. Denying machines never load the file, so there is nothing to
// record.
func (mc *machine) auditProjectConfig(w workspaces.Workspace, sessionID string) {
	if mc.audit == nil || !mc.pol.ProjectConfigAllowed() {
		return
	}
	if keys := projectOverrideKeys(w.Path); len(keys) > 0 {
		mc.audit.projectConfigOverride(w.ID, sessionID, keys)
	}
}

func (mc *machine) opWorkspaceSuggest(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		Prefix string `json:"prefix"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dirs, err := workspaces.Suggest(a.Prefix, mc.pol.WorkspaceRoots)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"directories": orEmpty(dirs)}, nil
}

func (mc *machine) opWorkspaceCreate(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		Path     string `json:"path"`
		Title    string `json:"title,omitempty"`
		Worktree *struct {
			From   string `json:"from"`
			Branch string `json:"branch"`
			Base   string `json:"base,omitempty"`
		} `json:"worktree,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if a.Worktree != nil {
		from, ok := mc.workspaces.Get(a.Worktree.From)
		if !ok {
			return nil, notFound("workspace")
		}
		w, err := mc.workspaces.CreateWorktree(ctx, from, a.Worktree.Branch, a.Worktree.Base, mc.pol.WorkspaceRoots)
		if err != nil {
			return nil, opErrf("forbidden", "%v", err)
		}
		return map[string]any{"workspace": w}, nil
	}
	title := a.Title
	if title == "" {
		// the folder's own name, not the whole path
		title = filepath.Base(filepath.Clean(a.Path))
		if title == "." || title == string(filepath.Separator) {
			title = a.Path
		}
	}
	w, err := mc.workspaces.Create(title, a.Path, mc.pol.WorkspaceRoots)
	if err != nil {
		return nil, opErrf("forbidden", "%v", err)
	}
	return map[string]any{"workspace": w}, nil
}

func (mc *machine) opWorkspaceRename(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId"`
		Title       string `json:"title"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	w, err := mc.workspaces.Rename(a.WorkspaceID, a.Title)
	if err != nil {
		return nil, notFound("workspace")
	}
	return map[string]any{"workspace": w}, nil
}

func (mc *machine) opWorkspaceArchive(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID    string `json:"workspaceId"`
		RemoveWorktree bool   `json:"removeWorktree,omitempty"`
		Force          bool   `json:"force,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if a.RemoveWorktree {
		w, ok := mc.workspaces.Get(a.WorkspaceID)
		if !ok {
			return nil, notFound("workspace")
		}
		if w.WorktreeOf == "" {
			return nil, opErrf("invalid", "workspace %q is not a worktree", w.Name)
		}
		from, ok := mc.workspaces.Get(w.WorktreeOf)
		if !ok {
			return nil, notFound("source workspace")
		}
		if err := workspaces.RemoveWorktree(ctx, from.Path, w.Path, a.Force); err != nil {
			return nil, backendErr(err)
		}
	}
	if err := mc.workspaces.Archive(a.WorkspaceID); err != nil {
		return nil, notFound("workspace")
	}
	return map[string]any{}, nil
}

func (mc *machine) opSessionList(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId,omitempty"`
		// IncludeArchived lists archived workspaces too: their sessions keep
		// an Auto map that has to be brought up to date.
		IncludeArchived bool `json:"includeArchived,omitempty"`
	}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
	}
	var wsList []workspaces.Workspace
	if a.WorkspaceID != "" {
		w, ok := mc.workspaces.Get(a.WorkspaceID)
		if !ok {
			return nil, notFound("workspace")
		}
		wsList = []workspaces.Workspace{w}
	} else {
		wsList = mc.workspaces.List(a.IncludeArchived)
	}
	type listed struct {
		s           backend.Session
		workspaceID string
	}
	var all []listed
	complete, answered := true, false
	var firstErr error
	hung, failed := map[string]bool{}, map[string]bool{}
	var before map[string]bool
	if mc.agents != nil {
		before = mc.agents.missingEngines()
		complete = len(before) == 0
	}
	for _, w := range wsList {
		sessList, whole, err := mc.listSessions(ctx, w.Path, hung, failed)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
		} else {
			answered = true
		}
		complete = complete && whole
		for _, s := range sessList {
			mc.trackSession(w, s)
			all = append(all, listed{s, w.ID})
		}
	}
	// Nothing could be listed at all: an error, as for one workspace. Some of them:
	// what there is, marked as not whole.
	if firstErr != nil && !answered {
		return nil, backendErr(firstErr)
	}
	// Enriched only once every listed session is tracked, so a parent's
	// childSummary counts children listed after it. Subagents are listed
	// too, under their own workspace (a parent and its child can live in
	// different worktrees), carrying parentId/rootId so the list marks them
	// rather than hiding them. enrichAll shares one ChildSummaries() pass
	// across the whole listing instead of one ChildSummary() scan per
	// session (sessions_test.go's TestChildSummariesMatchesChildSummary
	// covers the O(N²) this replaced).
	sessList := make([]backend.Session, len(all))
	workspaceIDs := make([]string, len(all))
	for i, l := range all {
		sessList[i] = l.s
		workspaceIDs[i] = l.workspaceID
	}
	out := mc.enrichAll(sessList, workspaceIDs)
	res := map[string]any{"sessions": orEmpty(out)}
	if !complete {
		res["complete"] = false
		if engines := mc.unlisted(before, failed); len(engines) > 0 {
			res["unlisted"] = engines
		}
	}
	// Not complete:false, which Cerea reads as "try again": this never changes.
	if mc.listsFromMemory() {
		res["fromMemory"] = true
	}
	return res, nil
}

// agentListTimeout is how long one of several agents may take to list a folder.
var agentListTimeout = 5 * time.Second

// listSessions is one workspace's listing over every agent, and whether it is
// whole. One agent failing loses only its own sessions; it is an error when
// none could list. The agents are asked at once, each with a deadline when
// there are several. hung, when not nil, is the ones that ran past it: a caller
// listing many folders passes the same map, so one hung agent costs one wait.
// failed, when not nil, gets the ids of the agents that did not list it all.
func (mc *machine) listSessions(ctx context.Context, dir string, hung, failed map[string]bool) ([]backend.Session, bool, error) {
	type answer struct {
		sessions []backend.Session
		complete bool
		err      error
	}
	whole := mc.agents == nil || !mc.agents.missing()
	backs := mc.backs()
	answers := make([]chan answer, len(backs))
	lctx, cancel := ctx, context.CancelFunc(func() {})
	if len(backs) > 1 {
		lctx, cancel = context.WithTimeout(ctx, agentListTimeout)
	}
	defer cancel()
	for i, b := range backs {
		if hung[b.ID()] {
			continue
		}
		ch := make(chan answer, 1)
		answers[i] = ch
		go func() {
			sessions, complete, err := listOf(lctx, b, dir)
			ch <- answer{sessions, complete, err}
		}()
	}
	var all []backend.Session
	var firstErr error
	answered := false
	for i, b := range backs {
		res := answer{err: fmt.Errorf("%s did not answer in time", b.ID())}
		if answers[i] != nil {
			select {
			case res = <-answers[i]:
			case <-lctx.Done():
				// An adapter that ignores its context is left behind.
				select {
				case res = <-answers[i]:
				default:
				}
			}
			if len(backs) > 1 && res.err != nil && lctx.Err() != nil && ctx.Err() == nil && hung != nil {
				hung[b.ID()] = true
			}
		}
		for _, s := range res.sessions {
			mc.mat.SetSource(s.ID, b.ID())
		}
		all = append(all, res.sessions...)
		whole = whole && res.complete && res.err == nil
		if failed != nil && (!res.complete || res.err != nil) {
			failed[b.ID()] = true
		}
		if res.err == nil {
			answered = true
		} else if firstErr == nil {
			firstErr = res.err
		}
	}
	if answered {
		firstErr = nil
	}
	return all, whole, firstErr
}

// unlisted is the engines whose sessions a listing that is not whole may lack:
// those missing when it began (before: one attached meanwhile may be only partly
// in it), those not running now and those in failed. nil when that cannot be
// said, as when one of them is no engine galopin knows.
func (mc *machine) unlisted(before, failed map[string]bool) []string {
	if mc.agents == nil {
		return nil
	}
	set := mc.agents.missingEngines()
	maps.Copy(set, before)
	for id := range failed {
		b, ok := mc.backByID(id)
		if !ok || mc.engineOf(b) == "" {
			return nil
		}
		set[mc.engineOf(b)] = true
	}
	var out []string
	for _, engine := range agentOrder {
		if set[engine] {
			out = append(out, engine)
		}
	}
	return out
}

// listOf is one agent's listing of a workspace.
func listOf(ctx context.Context, b backend.Backend, dir string) ([]backend.Session, bool, error) {
	if l, ok := b.(backend.CompleteLister); ok {
		return l.ListSessionsComplete(ctx, dir)
	}
	sessions, err := b.ListSessions(ctx, dir)
	return sessions, err == nil, err
}

// listsFromMemory says an agent cannot list sessions (backend.MemoryLister).
func (mc *machine) listsFromMemory() bool {
	return slices.ContainsFunc(mc.backs(), func(b backend.Backend) bool {
		m, ok := b.(backend.MemoryLister)
		return ok && m.ListsFromMemory()
	})
}

// listEverywhere lists every workspace, archived ones included, and tracks what it
// finds. complete says an id missing from the answer is on none of them.
func (mc *machine) listEverywhere(ctx context.Context) (ids map[string]bool, complete bool) {
	ids, complete = map[string]bool{}, !mc.listsFromMemory()
	hung := map[string]bool{}
	for _, w := range mc.workspaces.List(true) {
		sessions, whole, err := mc.listSessions(ctx, w.Path, hung, nil)
		complete = complete && whole && err == nil
		for _, s := range sessions {
			mc.trackSession(w, s)
			ids[s.ID] = true
		}
	}
	return ids, complete
}

// findSession is resolveSession for session.get and session.delete: an id this
// process does not track is looked for again in every workspace, archived ones
// included, so not_found is only said when the listings could have shown it.
func (mc *machine) findSession(ctx context.Context, sessionID string) (dir, workspaceID string, operr *link.OpError) {
	if dir, workspaceID, operr = mc.resolveSession(sessionID); operr == nil {
		return dir, workspaceID, nil
	}
	_, complete := mc.listEverywhere(ctx)
	if dir, workspaceID, operr = mc.resolveSession(sessionID); operr == nil || complete {
		return dir, workspaceID, operr
	}
	unknown := opErrf("unavailable", "the sessions on this computer could not all be listed, so it is not known whether this one is there")
	unknown.Details = map[string]any{"reason": "listing_incomplete"}
	return "", "", unknown
}

func (mc *machine) opSessionGet(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, workspaceID, operr := mc.findSession(ctx, a.SessionID)
	if operr != nil {
		return nil, operr
	}
	s, err := mc.backFor(a.SessionID).GetSession(ctx, dir, a.SessionID)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"session": mc.enrich(s, workspaceID)}, nil
}

func (mc *machine) opSessionCreate(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId"`
		Title       string `json:"title,omitempty"`
		ModeID      string `json:"modeId,omitempty"`
		ModelID     string `json:"modelId,omitempty"`
		Backend     string `json:"backend,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	w, ok := mc.workspaces.Get(a.WorkspaceID)
	if !ok {
		return nil, notFound("workspace")
	}
	back, operr := mc.backendArg(a.Backend)
	if operr != nil {
		return nil, operr
	}
	if a.ModelID != "" && !mc.modelAllowed(ctx, back, w.Path, a.ModelID) {
		return nil, opErrf("forbidden", "model %q is not a gateway model, and this machine allows only the gateway's models", a.ModelID)
	}
	// A session is created for a prompt: not when that one would be refused.
	if err := mc.checkSend(ctx, back, w.Path); err != nil {
		return nil, backendErr(err)
	}
	s, err := mc.createSession(ctx, back, w.Path, backend.CreateSessionOptions{Title: a.Title, ModeID: a.ModeID, ModelID: a.ModelID})
	if err != nil {
		return nil, backendErr(err)
	}
	mc.trackNewSession(w, s)
	mc.auditProjectConfig(w, s.ID)
	return map[string]any{"session": mc.enrich(s, w.ID)}, nil
}

// checkSend refuses, before a session is created, when its first prompt would
// not be sent (backend.ErrNotSent).
func (mc *machine) checkSend(ctx context.Context, back backend.Backend, dir string) error {
	if c, ok := back.(backend.SendChecker); ok {
		return c.CheckSend(ctx, dir)
	}
	return nil
}

func (mc *machine) opSessionPrompt(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID       string               `json:"sessionId"`
		Text            string               `json:"text"`
		ClientMessageID string               `json:"clientMessageId,omitempty"`
		Attachments     []backend.Attachment `json:"attachments,omitempty"`
		Force           bool                 `json:"force,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	// The workspace as the turn finds it, before the engine can touch it
	// (session.changes); bounded, and best effort.
	snapCtx, cancelSnap := context.WithTimeout(ctx, 5*time.Second)
	mc.beginTurn(snapCtx, a.SessionID, dir)
	cancelSnap()
	// Cancellation notes held since the person's Stop ride with this prompt.
	preface, held := mc.takeHeldFor(a.SessionID)
	err := mc.checkTurn(ctx, mc.backFor(a.SessionID), dir, a.SessionID, a.Force)
	if err == nil {
		err = mc.backFor(a.SessionID).Prompt(ctx, dir, a.SessionID, backend.Prompt{
			Text: a.Text, ClientMessageID: a.ClientMessageID, Attachments: a.Attachments, Preface: preface,
		})
	}
	if err != nil {
		if len(held) > 0 {
			mc.agentTools.restoreHeld(a.SessionID, held)
		}
		return nil, backendErr(err)
	}
	return map[string]any{}, nil
}

// opSessionDequeue implements `session.dequeue`: withdraw a follow-up prompt that is
// still waiting for the running turn to end (capability `queue`).
func (mc *machine) opSessionDequeue(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		ID        string `json:"id"`
	}
	if err := json.Unmarshal(args, &a); err != nil || a.ID == "" {
		return nil, opErrf("invalid", "sessionId and id are required")
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	dq, ok := mc.backFor(a.SessionID).(backend.Dequeuer)
	if !ok || !mc.backFor(a.SessionID).Capabilities().Queue {
		return nil, opErrf("unsupported", "backend %s does not queue prompts", mc.backFor(a.SessionID).ID())
	}
	// A session waiting for the answer to that message is told it will not come.
	withdrawn := func(bool) {}
	if mc.agentTools != nil {
		withdrawn = mc.agentTools.withdrawing(a.SessionID, a.ID)
	}
	err := dq.Dequeue(ctx, dir, a.SessionID, a.ID)
	withdrawn(err == nil)
	if err != nil {
		if errors.Is(err, backend.ErrNotQueued) {
			return nil, opErrf("not_found", "%v", err)
		}
		return nil, backendErr(err)
	}
	return map[string]any{}, nil
}

// opSessionFork implements `session.fork` (capability `fork`): a new session in the same
// workspace that continues from a copy of this one, up to the turn ending with messageId
// (absent: the whole session).
func (mc *machine) opSessionFork(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		MessageID string `json:"messageId"`
		Title     string `json:"title"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, workspaceID, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	forker, ok := mc.backFor(a.SessionID).(backend.Forker)
	if !ok || !mc.backFor(a.SessionID).Capabilities().Fork {
		return nil, opErrf("unsupported", "backend %s cannot fork a session", mc.backFor(a.SessionID).ID())
	}
	if status, known := mc.mat.Status(a.SessionID); known && (status == backend.StatusBusy || status == backend.StatusRetry) {
		return nil, opErrf("invalid", "the session is mid-turn; stop it before forking")
	}
	// The fork of a session on Plan stays on Plan, where Plan is all there is of it.
	_, ownModes := mc.backFor(a.SessionID).(backend.OwnModes)
	onPlan := ownModes && mc.permissionMode(a.SessionID) == string(permrules.Deny)
	s, err := forker.Fork(ctx, dir, a.SessionID, a.MessageID, a.Title)
	if err != nil {
		return nil, backendErr(err)
	}
	if onPlan {
		if err := mc.holdOnPlan(ctx, dir, s.ID); err != nil {
			if derr := mc.backFor(a.SessionID).DeleteSession(ctx, dir, s.ID); derr != nil {
				logf("warning: the fork %s, which could not be put on Plan, was not deleted: %v", s.ID, derr)
			}
			return nil, backendErr(err)
		}
	}
	if w, ok := mc.workspaces.Get(workspaceID); ok {
		mc.trackNewSession(w, s)
	}
	return map[string]any{"session": mc.enrich(s, workspaceID)}, nil
}

func (mc *machine) opSessionCancel(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		// Background also ends the commands of the session and of those below it.
		Background bool `json:"background"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	if mc.agentTools != nil {
		mc.agentTools.noteStopped(a.SessionID) // a Stop is not a result (ADR 0099)
	}
	// The engine drops what the stopped turn was asking and may not say so. Listed before the
	// cancel, so that an ask of a later turn is not closed with them.
	asks := mc.mat.PendingPermissionRequests(a.SessionID)
	if err := mc.backFor(a.SessionID).Cancel(ctx, dir, a.SessionID); err != nil {
		return nil, backendErr(err)
	}
	for _, req := range asks {
		mc.mat.WithdrawPermission(a.SessionID, req.ID)
	}
	if a.Background {
		if err := mc.stopBackground(ctx, dir, a.SessionID); err != nil {
			return nil, backendErr(err)
		}
	}
	return map[string]any{}, nil
}

// stopBackground ends the ordinary background commands of a session, already
// stopped, and of everything below it, and stops the turns that the news of an
// ended command starts. Parents go first: stopping one cancels its background
// subagents, so what a child does next does not reach it.
func (mc *machine) stopBackground(ctx context.Context, dir, sessionID string) error {
	stopper, ok := mc.backFor(sessionID).(backend.BackgroundStopper)
	if !ok {
		return nil
	}
	below := mc.mat.Descendants(sessionID)
	ids := append([]string{sessionID}, below...)
	if mc.agentTools != nil {
		mc.agentTools.noteTreeStopped(ids)
	}
	var firstErr error
	for i, id := range ids {
		d := dir
		if i > 0 {
			if wd, ok := mc.mat.WorkspaceDir(id); ok && wd != "" {
				d = wd
			}
			st, _ := mc.mat.Status(id)
			if st == backend.StatusBusy || st == backend.StatusRetry || mc.mat.Background(id) != nil {
				if err := mc.backFor(id).Cancel(ctx, d, id); err != nil && firstErr == nil {
					firstErr = err
				}
			}
		}
		had, err := stopper.StopBackground(ctx, []string{id})
		if err != nil && firstErr == nil {
			firstErr = err
		}
		if len(had) > 0 {
			if err := mc.backFor(id).Cancel(ctx, d, id); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

func (mc *machine) opSessionRename(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		Title     string `json:"title"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, workspaceID, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	s, err := mc.backFor(a.SessionID).RenameSession(ctx, dir, a.SessionID, a.Title)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"session": mc.enrich(s, workspaceID)}, nil
}

func (mc *machine) opSessionDelete(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.findSession(ctx, a.SessionID)
	if operr != nil {
		return nil, operr
	}
	switch err := mc.backFor(a.SessionID).DeleteSession(ctx, dir, a.SessionID); {
	case errors.Is(err, backend.ErrDeleteUnsupported):
		return nil, opErrf("unsupported", "%v", err)
	case errors.Is(err, backend.ErrDeleteNoAnswer):
		return nil, opErrf("unavailable", "%v", err)
	case err != nil:
		return nil, backendErr(err)
	}
	mc.turns().Forget(a.SessionID)
	mc.mat.ForgetAsks(a.SessionID)
	// confirmed tells Cerea the engine said so: an older galopin answered {}
	// even when nothing was deleted.
	return map[string]any{"confirmed": true}, nil
}

// opUserSessionDelete is a user's delete or archive: opSessionDelete, then the
// delegate and report records of the id go, as the next session may get it.
// (session_cleanup calls opSessionDelete and forgets them itself.)
func (mc *machine) opUserSessionDelete(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
	}
	at := mc.agentTools
	if at == nil || json.Unmarshal(args, &a) != nil {
		return mc.opSessionDelete(ctx, args)
	}
	// Held first: the turn the delete ends must not be reported as a result.
	rec := at.holdReport(a.SessionID)
	res, operr := mc.opSessionDelete(ctx, args)
	if operr != nil {
		at.releaseReport(a.SessionID, rec)
		return nil, operr
	}
	at.forgetDeleted(a.SessionID, rec)
	at.forgetMark(a.SessionID)
	return res, nil
}

func (mc *machine) opSessionSetMode(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		ModeID    string `json:"modeId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, workspaceID, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	s, err := mc.setSessionMode(ctx, dir, a.SessionID, a.ModeID)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"session": mc.enrich(s, workspaceID)}, nil
}

func (mc *machine) opSessionSetModel(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		ModelID   string `json:"modelId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, workspaceID, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	if !mc.modelAllowed(ctx, mc.backFor(a.SessionID), dir, a.ModelID) {
		return nil, opErrf("forbidden", "model %q is not a gateway model, and this machine allows only the gateway's models", a.ModelID)
	}
	s, err := mc.backFor(a.SessionID).SetModel(ctx, dir, a.SessionID, a.ModelID)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"session": mc.enrich(s, workspaceID)}, nil
}

// opSessionSetEffort sets (or, with null, clears) the thinking effort sent
// with the session's prompts (PROTOCOL.md §6 session.setEffort).
func (mc *machine) opSessionSetEffort(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string  `json:"sessionId"`
		Effort    *string `json:"effort"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	effort := ""
	if a.Effort != nil {
		effort = strings.TrimSpace(*a.Effort)
		if effort == "" || len(effort) > 32 {
			return nil, opErrf("invalid", "effort must be a variant id, or null for the model's default")
		}
	}
	dir, workspaceID, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	setter, ok := mc.backFor(a.SessionID).(backend.EffortSetter)
	if !ok || !mc.backFor(a.SessionID).Capabilities().Efforts {
		return nil, opErrf("unsupported", "backend %s has no efforts capability", mc.backFor(a.SessionID).ID())
	}
	s, err := setter.SetEffort(ctx, dir, a.SessionID, effort)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"session": mc.enrich(s, workspaceID)}, nil
}

// permissionMode is the selector's word for a session ("" when the backend has
// no permission rules to select over).
func (mc *machine) permissionMode(sessionID string) string {
	rh, ok := mc.ruleHost(sessionID)
	if !ok {
		return ""
	}
	return string(rh.PermissionMode(sessionID))
}

// autoClasses is an Auto session's per-class map (nil when it is not on Auto).
func (mc *machine) autoClasses(sessionID string) map[string]string {
	if ah, ok := mc.backFor(sessionID).(backend.AutoHost); ok {
		m, _ := ah.AutoClasses(sessionID)
		return m
	}
	return nil
}

// staleDeny is the stale-deny verdict for a session's root (false when the
// backend has no verdict to give).
func (mc *machine) staleDeny(sessionID string) bool {
	rh, ok := mc.ruleHost(sessionID)
	if !ok {
		return false
	}
	return rh.StaleDeny(sessionID)
}

// stalePolicy is the stale-policy verdict for a session's root (false when
// the backend has no verdict to give).
func (mc *machine) stalePolicy(sessionID string) bool {
	rh, ok := mc.ruleHost(sessionID)
	if !ok {
		return false
	}
	return rh.StalePolicy(sessionID)
}

func (mc *machine) opSessionSync(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		Epoch     string `json:"epoch,omitempty"`
		AfterSeq  int64  `json:"afterSeq,omitempty"`
		Limit     int    `json:"limit,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	mc.refresh(ctx, a.SessionID)
	res, err := mc.mat.Sync(ctx, a.SessionID, a.Epoch, a.AfterSeq)
	if err != nil {
		if errors.Is(err, sessions.ErrDeletedSession) {
			return nil, sessionGone()
		}
		if errors.Is(err, sessions.ErrUnknownSession) {
			return nil, notFound("session")
		}
		return nil, backendErr(err)
	}
	// Seeded history skips the ask pre-filter, so a sync that (re)builds a
	// Deny root's view can surface its pending asks as cards again. Sweep
	// them through the same pre-filter a live ask takes: consulting it
	// consumes each ask and sends the Deny rejection out of its own
	// goroutine — one reply, one audit row — so what is left for the sweep
	// here is only to withdraw the card the ask would have flashed, the way
	// an answered ask is withdrawn. Sweeping used to reject a second time
	// beside the filter's own rejection, double-auditing every seeded ask.
	// Best effort — a sync that cannot resolve the session's directory
	// still answers with its snapshot.
	if _, _, derr := mc.resolveSession(a.SessionID); derr == nil {
		for _, req := range mc.mat.SweepDeniedAsks(a.SessionID) {
			mc.mat.WithdrawPermission(req.SessionID, req.ID)
		}
	} else {
		logf("permissions: sync sweep skipped for %s: %v", a.SessionID, derr)
	}
	out := map[string]any{"epoch": res.Epoch, "seq": res.Seq}
	if res.Snapshot != nil {
		out["snapshot"] = res.Snapshot
		// The history-paging trim (PROTOCOL.md §6 session.sync limit): the
		// NEWEST limit messages only, with hasMore/before saying what the
		// caller may page below. Wire-only — the materializer keeps the
		// whole transcript for its own uses (session.children's spawn
		// anchors, a later unlimited sync). The trim is offered only by a
		// backend that can also serve the older pages: hasMore must never
		// promise a page session.history cannot give.
		if a.Limit > 0 {
			if _, ok := mc.backFor(a.SessionID).(backend.HistoryPager); ok && mc.backFor(a.SessionID).Capabilities().HistoryPaging {
				snap := *res.Snapshot
				hasMore := false
				before := ""
				if n := len(snap.Messages); n > a.Limit {
					snap.Messages = append([]backend.TranscriptEntry(nil), snap.Messages[n-a.Limit:]...)
					hasMore = true
					before = snap.Messages[0].Message.ID
				}
				// Transcript has a MarshalJSON of its own, so the two paging
				// fields cannot ride an embedding — the promoted marshaler
				// would emit the transcript alone. Marshal the transcript,
				// then add them to the object it produced.
				raw, err := json.Marshal(snap)
				if err != nil {
					return nil, backendErr(err)
				}
				var m map[string]any
				if err := json.Unmarshal(raw, &m); err != nil {
					return nil, backendErr(err)
				}
				m["hasMore"] = hasMore
				if before != "" {
					m["before"] = before
				}
				out["snapshot"] = m
			}
		}
		return out, nil
	}
	envs := make([]map[string]any, 0, len(res.Events))
	for _, env := range res.Events {
		root := env.RootSessionID
		if root == "" {
			root = env.SessionID
		}
		envs = append(envs, map[string]any{
			"sessionId": env.SessionID, "epoch": env.Epoch, "seq": env.Seq, "rootSessionId": root, "event": eventToWire(env.Event),
		})
	}
	out["events"] = orEmpty(envs)
	return out, nil
}

// opSessionHistory serves one older page of a session's transcript
// (PROTOCOL.md §6 session.history): messages only — no permissions,
// questions, status or usage, which are live state no older page carries —
// in the same per-message shape session.sync's snapshot maps them. The op
// is optional: a backend without the historyPaging capability answers
// unsupported, and an older galopin answers the unknown op unsupported the
// usual way.
func (mc *machine) opSessionHistory(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		Before    string `json:"before"`
		Limit     int    `json:"limit"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if a.SessionID == "" {
		return nil, opErrf("invalid", "sessionId is required")
	}
	if a.Before == "" {
		return nil, opErrf("invalid", "before is required")
	}
	if a.Limit < 1 || a.Limit > 500 {
		return nil, opErrf("invalid", "limit must be between 1 and 500")
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	pager, ok := mc.backFor(a.SessionID).(backend.HistoryPager)
	if !ok || !mc.backFor(a.SessionID).Capabilities().HistoryPaging {
		return nil, opErrf("unsupported", "backend %s has no historyPaging capability", mc.backFor(a.SessionID).ID())
	}
	page, err := pager.History(ctx, dir, a.SessionID, a.Before, a.Limit)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{
		"messages": orEmpty(page.Entries),
		"hasMore":  page.HasMore,
		"before":   page.Before,
	}, nil
}

func (mc *machine) opSessionDiff(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	// The checkout's uncommitted changes, from git, are what the pane shows: a
	// backend's own session diff misses files a shell command wrote. Only a
	// workspace outside git falls back to the backend's notion of a diff.
	if files, err := checkout.Diff(ctx, dir); err == nil {
		return map[string]any{"files": orEmpty(redactDiffs(files, mc.hideIn(ctx, dir)))}, nil
	} else if !errors.Is(err, checkout.ErrNotARepo) {
		return nil, backendErr(err)
	}
	differ, ok := mc.backFor(a.SessionID).(backend.Differ)
	if !ok {
		return nil, opErrf("unsupported", "backend %s has no diff capability", mc.backFor(a.SessionID).ID())
	}
	files, err := differ.Diff(ctx, dir, a.SessionID)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"files": orEmpty(redactDiffs(files, mc.hideIn(ctx, dir)))}, nil
}

func (mc *machine) opSessionChildren(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, workspaceID, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	childrener, ok := mc.backFor(a.SessionID).(backend.Childrener)
	if !ok {
		return nil, opErrf("unsupported", "backend %s has no children capability", mc.backFor(a.SessionID).ID())
	}
	children, err := childrener.Children(ctx, dir, a.SessionID)
	if err != nil {
		return nil, backendErr(err)
	}
	// The answer is the authoritative list of children: drop the materializer's
	// learned edges for children it no longer has, so a deleted subagent stops
	// being counted (the backend's child maps forget the same child on its
	// own 404). The op's guard against the spawn race lives in
	// ReconcileChildren.
	live := make([]string, 0, len(children))
	for _, c := range children {
		live = append(live, c.ID)
	}
	mc.mat.ReconcileChildren(a.SessionID, live)
	// Each child is anchored at the parent's tool call that spawned it: the
	// parent's transcript records the child's session id on that call.
	spawnedBy := map[string]string{}
	if parent, err := mc.mat.Sync(ctx, a.SessionID, "", 0); err == nil && parent.Snapshot != nil {
		for _, entry := range parent.Snapshot.Messages {
			for _, part := range entry.Parts {
				if part.Type == backend.PartTool && part.SubtaskSessionID != "" {
					spawnedBy[part.SubtaskSessionID] = part.CallID
				}
			}
		}
	}
	out := make([]backend.Session, 0, len(children))
	for _, c := range children {
		// A child this process never watched has no transcript yet: read it
		// once so a turn a Stop cut short is told from one that finished.
		if st, known := mc.mat.Status(c.ID); !known || st == backend.StatusIdle {
			if !mc.mat.HasMessages(c.ID) {
				mc.mat.Track(dir, c)
				_, _ = mc.mat.Sync(ctx, c.ID, "", 0)
			}
		}
		// Register the tree edge with the materializer too: a child the
		// backend reports here may never have been Tracked from its own
		// events yet, and its parent linkage is what routes its later
		// envelopes (and inherits auto-accept) to this session's root.
		if c.ParentID == "" {
			c.ParentID = a.SessionID
		}
		mc.mat.Track(dir, c)
		c.ParentToolCallID = spawnedBy[c.ID]
		out = append(out, mc.enrich(c, workspaceID))
	}
	return map[string]any{"sessions": orEmpty(out)}, nil
}

// revertTarget is the checked arguments of session.revert and session.revertPreview.
func (mc *machine) revertTarget(args json.RawMessage) (dir, sessionID, messageID string, operr *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		MessageID string `json:"messageId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return "", "", "", invalidArgs(err)
	}
	if a.MessageID == "" {
		return "", "", "", opErrf("invalid", "messageId is required")
	}
	dir, _, operr = mc.resolveSession(a.SessionID)
	return dir, a.SessionID, a.MessageID, operr
}

// midTurn refuses a rollback under a running turn.
func (mc *machine) midTurn(sessionID string) *link.OpError {
	if status, known := mc.mat.Status(sessionID); known && (status == backend.StatusBusy || status == backend.StatusRetry) {
		return opErrf("invalid", "the session is mid-turn; stop it before rolling back")
	}
	return nil
}

// opSessionRevertPreview lists the files session.revert would restore, changing nothing.
func (mc *machine) opSessionRevertPreview(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	dir, sessionID, messageID, operr := mc.revertTarget(args)
	if operr != nil {
		return nil, operr
	}
	previewer, ok := mc.backFor(sessionID).(backend.RevertPreviewer)
	if !ok || !mc.backFor(sessionID).Capabilities().RevertPreview {
		return nil, opErrf("unsupported", "backend %s cannot preview a rollback", mc.backFor(sessionID).ID())
	}
	if operr := mc.midTurn(sessionID); operr != nil {
		return nil, operr
	}
	files, err := previewer.RevertPreview(ctx, dir, sessionID, messageID)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"files": orEmpty(files)}, nil
}

// opSessionRevert rolls a session back to just before messageId (PROTOCOL.md
// §6 session.revert), then drops the materializer's copy of its history so a
// fresh session.sync re-reads the rolled-back transcript.
func (mc *machine) opSessionRevert(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	dir, sessionID, messageID, operr := mc.revertTarget(args)
	if operr != nil {
		return nil, operr
	}
	reverter, ok := mc.backFor(sessionID).(backend.Reverter)
	if !ok || !mc.backFor(sessionID).Capabilities().Revert {
		return nil, opErrf("unsupported", "backend %s has no revert capability", mc.backFor(sessionID).ID())
	}
	if operr := mc.midTurn(sessionID); operr != nil {
		return nil, operr
	}
	if err := reverter.Revert(ctx, dir, sessionID, messageID); err != nil {
		var partial *backend.PartialRevertError
		if errors.As(err, &partial) {
			// the history is back though some files are not: the client must still re-sync,
			// and the person is told which files remain
			mc.mat.Reseed(sessionID)
			return nil, opErrf("backend", "%v", partial)
		}
		return nil, backendErr(err)
	}
	mc.mat.Reseed(sessionID)
	return map[string]any{}, nil
}

// opSessionUnrevert undoes the last revert while no new prompt has been sent.
func (mc *machine) opSessionUnrevert(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	reverter, ok := mc.backFor(a.SessionID).(backend.Reverter)
	if !ok || !mc.backFor(a.SessionID).Capabilities().Revert || !mc.backFor(a.SessionID).Capabilities().Unrevert {
		return nil, opErrf("unsupported", "backend %s cannot undo a rollback", mc.backFor(a.SessionID).ID())
	}
	if err := reverter.Unrevert(ctx, dir, a.SessionID); err != nil {
		return nil, backendErr(err)
	}
	mc.mat.Reseed(a.SessionID)
	return map[string]any{}, nil
}

// opSessionAttachment serves one image a tool part listed (PROTOCOL.md §6),
// as {mime, data: base64}. The sha is not a capability: the backend answers
// only for images this session itself produced.
func (mc *machine) opSessionAttachment(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		SHA256    string `json:"sha256"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if !validSHA256(a.SHA256) {
		return nil, opErrf("invalid", "sha256 must be 64 lowercase hex characters")
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	src, ok := mc.backFor(a.SessionID).(backend.AttachmentSource)
	if !ok {
		return nil, opErrf("unsupported", "backend %s has no toolImages capability", mc.backFor(a.SessionID).ID())
	}
	mime, data, err := src.Attachment(ctx, dir, a.SessionID, a.SHA256)
	switch {
	case errors.Is(err, backend.ErrAttachmentUnknown), errors.Is(err, backend.ErrAttachmentGone):
		return nil, opErrf("not_found", "%v", err)
	case err != nil:
		return nil, backendErr(err)
	}
	return map[string]any{"mime": mime, "data": base64.StdEncoding.EncodeToString(data)}, nil
}

func validSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func (mc *machine) opSessionCompact(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		Force     bool   `json:"force,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	compactor, ok := mc.backFor(a.SessionID).(backend.Compactor)
	if !ok || !mc.backFor(a.SessionID).Capabilities().Compact {
		return nil, opErrf("unsupported", "backend %s has no compact capability", mc.backFor(a.SessionID).ID())
	}
	if err := mc.checkTurn(ctx, mc.backFor(a.SessionID), dir, a.SessionID, a.Force); err != nil {
		return nil, backendErr(err)
	}
	if err := compactor.Compact(ctx, dir, a.SessionID); err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{}, nil
}

func (mc *machine) opPermissionReply(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string      `json:"sessionId"`
		RequestID string      `json:"requestId"`
		Decision  string      `json:"decision"`
		Message   string      `json:"message,omitempty"`
		Actor     *replyActor `json:"actor,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	actor, operr := parseActor(a.Actor)
	if operr != nil {
		return nil, operr
	}
	if (actor.Kind == actorReviewModel || actor.Kind == actorRule) && a.Decision != string(backend.DecisionOnce) {
		// A reviewer only allows, and only once: never "always", and no reject
		// (it escalates instead). The machine holds this line whatever Cerea does.
		return nil, opErrf("invalid", "a review-model reply is once, not %q", a.Decision)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	// One answer path for opencode's asks and galopin's own (gp_).
	asked := mc.askedRequest(a.SessionID, a.RequestID)
	if asked == nil && !strings.HasPrefix(a.RequestID, "gp_") {
		// An opencode request this session never raised (or one already withdrawn): it is not
		// forwarded, so a reply cannot answer another session's ask or guess an id.
		mc.mat.WithdrawPermission(a.SessionID, a.RequestID)
		mc.audit.permissionReply(a.SessionID, a.RequestID, "", a.Decision, actor, false, false, "unknown request, not forwarded")
		return map[string]any{"alreadyResolved": true}, nil
	}
	if actor.Kind == actorRule && (asked == nil || (!asked.ReadOnly && !asked.OutsideListing &&
		!mc.relayedByRule(a.SessionID, *asked) && !mc.secretRulesRun(a.SessionID, *asked))) {
		// The rule exists for the machine's own read-only marks, for a relayed
		// call this session's own word lets run, and for outside access Secret
		// rules would have run.
		return nil, opErrf("invalid", "a rule reply is only for an ask the machine marked read-only, outside access the secret rules would run, or a call to another computer this session's permissions allow")
	}
	if actor.Kind == actorReviewModel && asked != nil && asked.Metadata["ownSetup"] == true {
		return nil, opErrf("invalid", "a turn on an agent with your own settings is yours to allow")
	}
	// A write into a git directory is never the approval model's to allow, however the path
	// reaches it: a link from outside the project can look like any other outside file.
	if rh, ok := mc.ruleHost(a.SessionID); ok && actor.Kind == actorReviewModel && asked != nil &&
		mc.decidePolicy(rh).Protected.GitHit(mc.askRequest(dir, *asked)) {
		return nil, opErrf("invalid", "a write into a git directory is only the user's to allow")
	}
	tool := ""
	if asked != nil {
		tool = asked.Tool
	}
	// A human's "always" stands on a credential ask (the exception is marked
	// OverAsk); never for the loop class or galopin's own paths, and never
	// from a reviewer or a rule.
	overAsk := false
	if rh, ok := mc.ruleHost(a.SessionID); ok && actor.Kind == actorUser && asked != nil && a.Decision == string(backend.DecisionAlways) {
		overAsk = mc.humanAlwaysOverAsk(rh, dir, *asked)
	}
	decision, capped := backend.Decision(a.Decision), false
	policyNote := false
	if !overAsk {
		decision, capped = mc.capDecision(tool, decision)
	}
	if !overAsk && decision == backend.DecisionAlways && asked != nil && asked.Class != "" {
		// The ask's own class (a .env read, a path outside the project) may be
		// denied locally though its key is not.
		if c, err := decide.ParseClass(asked.Class); err == nil && mc.live.Permission().Denied(c) {
			decision, capped = backend.DecisionOnce, true
		}
	}
	// A card answered after the ceiling tightened under it: an approval never
	// goes past the ceiling, so it is sent as a rejection instead.
	if rh, ok := mc.ruleHost(a.SessionID); ok && asked != nil && !strings.HasPrefix(a.RequestID, "gp_") && decision != backend.DecisionReject {
		if res := mc.decideAsk(rh, dir, *asked); res.Verdict == decide.Reject && (res.Step == "deny" || res.Step == "floor") {
			decision, capped = backend.DecisionReject, true
			// The approval is refused by the machine, not declined by the person: the
			// model is told the machine's reason, whatever the card carried.
			a.Message = backend.PolicyRefusalNote(res.Reason)
			policyNote = true
		}
	}
	// "Always allow" is an exception galopin keeps on the root session, not an
	// approval opencode keeps for the workspace: opencode is answered "once",
	// always, so its invisible workspace-wide store is never filled. galopin's
	// own gp_ asks are never "always" (the backend reads one as once), and a
	// key the ceiling caps stores nothing (capDecision has already said once).
	// The exception is in force BEFORE the answer goes out, so the call that
	// follows the approved one is not asked again by a race.
	// A person's Deny is "do without this", not "stop": the agent is told so, with
	// the person's own words when the card carried any. (galopin's own gp_ asks
	// word their refusal themselves.)
	if decision == backend.DecisionReject && !policyNote && !strings.HasPrefix(a.RequestID, "gp_") {
		a.Message = backend.UserDeclinedNote(a.Message)
	}
	sent, audited, note := decision, decision, ""
	if rh, ok := mc.ruleHost(a.SessionID); ok && decision == backend.DecisionAlways && !strings.HasPrefix(a.RequestID, "gp_") {
		sent = backend.DecisionOnce
		if asked != nil {
			stored, why, err := mc.grantException(ctx, rh, dir, a.SessionID, asked, overAsk)
			if err != nil {
				logf("permissions: could not record the exception for %s (this one is allowed once): %v", asked.Tool, err)
				audited = backend.DecisionOnce
			} else if !stored {
				// No concrete file or command to scope it to: allowed once, said so.
				audited, note = backend.DecisionOnce, why
			}
		} else {
			audited = backend.DecisionOnce
		}
	}
	if err := mc.backFor(a.SessionID).ReplyPermission(ctx, dir, a.SessionID, a.RequestID, sent, a.Message); err != nil {
		if backend.IsNotFound(err) {
			// Already resolved (the machine answered it for a root that allows
			// it, or the backend restarted): close the card, say so, no error.
			mc.mat.WithdrawPermission(a.SessionID, a.RequestID)
			mc.audit.permissionReply(a.SessionID, a.RequestID, tool, string(audited), actor, capped, false, note)
			return map[string]any{"alreadyResolved": true}, nil
		}
		return nil, backendErr(err)
	}
	mc.audit.permissionReply(a.SessionID, a.RequestID, tool, string(audited), actor, capped, true, note)
	return map[string]any{}, nil
}

// opQuestionReply implements `question.reply` (the user-question tool
// design): answer with `decision: "answer"` and `answers` (one slice of
// chosen labels per question, in order), or dismiss it with `decision:
// "reject"`. `unsupported` when the backend has no native question
// mechanism (PROTOCOL.md/the task's "ACP reports questions: false").
func (mc *machine) opQuestionReply(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string     `json:"sessionId"`
		RequestID string     `json:"requestId"`
		Decision  string     `json:"decision"`
		Answers   [][]string `json:"answers,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	asker, ok := mc.backFor(a.SessionID).(backend.Asker)
	if !ok {
		return nil, opErrf("unsupported", "backend %s has no question capability", mc.backFor(a.SessionID).ID())
	}
	switch a.Decision {
	case "answer":
		if err := asker.ReplyQuestion(ctx, dir, a.SessionID, a.RequestID, a.Answers); err != nil {
			return nil, backendErr(err)
		}
	case "reject":
		if err := asker.RejectQuestion(ctx, dir, a.SessionID, a.RequestID); err != nil {
			return nil, backendErr(err)
		}
	default:
		return nil, opErrf("invalid", "decision must be %q or %q, got %q", "answer", "reject", a.Decision)
	}
	return map[string]any{}, nil
}

// pendingPermissionView is one waiting tool approval with the session
// context the inbox needs to render and link it: the owning session (a
// subagent's own id when it asked), its workspace, its title, and its root.
type pendingPermissionView struct {
	SessionID    string `json:"sessionId"`
	WorkspaceID  string `json:"workspaceId"`
	SessionTitle string `json:"sessionTitle"`
	RootID       string `json:"rootId,omitempty"`
	Request      any    `json:"request"`
}

// pendingQuestionView is the same, for a waiting question-tool ask.
type pendingQuestionView struct {
	SessionID    string `json:"sessionId"`
	WorkspaceID  string `json:"workspaceId"`
	SessionTitle string `json:"sessionTitle"`
	RootID       string `json:"rootId,omitempty"`
	Request      any    `json:"request"`
}

// opPermissionsPending answers `permissions.pending` (the Needs-you inbox's
// one round trip per machine): every pending permission and question the
// materializer holds, across all tracked sessions, each with the session
// context the panel needs to render and deep-link it. Asks persist on the
// machine — there is no server-side queue; this is a read of live state,
// and answering happens through the existing permission.reply/question.reply
// ops, whose replied/resolved events then clear the ask everywhere.
func (mc *machine) opPermissionsPending(ctx context.Context) (any, *link.OpError) {
	// Refresh titles from the backend first, the same pass session.list
	// does: a session created since this process started is untracked until
	// listed, and its title lives only on the backend.
	type listed struct {
		title       string
		workspaceID string
	}
	known := map[string]listed{}
	// A folder that cannot be listed costs its sessions' titles, and any ask not
	// yet tracked: the answer says it is not whole.
	complete := true
	hung := map[string]bool{}
	for _, w := range mc.workspaces.List(false) {
		sessList, whole, err := mc.listSessions(ctx, w.Path, hung, nil)
		complete = complete && whole && err == nil
		for _, s := range sessList {
			mc.trackSession(w, s)
			known[s.ID] = listed{title: s.Title, workspaceID: w.ID}
		}
	}
	permissions := []pendingPermissionView{}
	questions := []pendingQuestionView{}
	for _, id := range mc.mat.TrackedIDs() {
		perms := mc.mat.PendingPermissionRequests(id)
		asks := mc.mat.PendingQuestionRequests(id)
		if len(perms) == 0 && len(asks) == 0 {
			continue
		}
		title, workspaceID := "", ""
		if k, ok := known[id]; ok {
			title, workspaceID = k.title, k.workspaceID
		} else {
			// A tracked session the backend no longer lists (archived there,
			// or a child it never lists): fall back to the registry mapping
			// rather than dropping a live ask.
			mc.mu.Lock()
			workspaceID = mc.sessionWorkspaceID[id]
			mc.mu.Unlock()
		}
		root := mc.mat.RootOf(id)
		for _, req := range perms {
			req := req
			permissions = append(permissions, pendingPermissionView{
				SessionID: id, WorkspaceID: workspaceID, SessionTitle: title, RootID: root, Request: req,
			})
		}
		for _, req := range asks {
			req := req
			questions = append(questions, pendingQuestionView{
				SessionID: id, WorkspaceID: workspaceID, SessionTitle: title, RootID: root, Request: req,
			})
		}
	}
	res := map[string]any{"permissions": orEmpty(permissions), "questions": orEmpty(questions)}
	if !complete {
		res["complete"] = false
	}
	return res, nil
}

func (mc *machine) opBackendModes(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId,omitempty"`
		Backend     string `json:"backend,omitempty"`
	}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
	}
	// An unknown workspace (not registered yet, removed, or another machine's)
	// falls back to no folder: the same list as when none was named.
	dir := ""
	if w, ok := mc.workspaces.Get(a.WorkspaceID); a.WorkspaceID != "" && ok {
		dir = w.Path
	}
	back, operr := mc.backendArg(a.Backend)
	if operr != nil {
		return nil, operr
	}
	modes, err := back.Modes(ctx, dir)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"modes": orEmpty(modes)}, nil
}

func (mc *machine) opBackendModels(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId,omitempty"`
		Backend     string `json:"backend,omitempty"`
		// Refresh reads the list again at its source, however recent it is.
		Refresh bool `json:"refresh,omitempty"`
	}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
	}
	// An unknown workspace (not registered yet, removed, or another machine's)
	// falls back to no folder: the same list as when none was named.
	dir := ""
	if w, ok := mc.workspaces.Get(a.WorkspaceID); a.WorkspaceID != "" && ok {
		dir = w.Path
	}
	back, operr := mc.backendArg(a.Backend)
	if operr != nil {
		return nil, operr
	}
	if err := mc.refreshModels(ctx, back, dir, a.Refresh); err != nil {
		return nil, opErrf("backend", "%s's models could not be read again: %v", agentName(mc.engineOf(back)), err)
	}
	models, hidden, err := mc.offeredModels(ctx, back, dir)
	if err != nil {
		return nil, backendErr(err)
	}
	// hidden lets the panel say why the list is short (PROTOCOL.md §6) instead
	// of looking broken; the ids themselves never leave the machine.
	return map[string]any{"models": orEmpty(models), "hidden": hidden}, nil
}

// opBackendCommands answers the / menu's listing (PROTOCOL.md §6
// backend.commands): the workspace's commands with their origin, shell
// facts and template hash — never a template. Like backend.models, the
// caller names a workspace or a session; one of the two is required,
// because a command list is a directory's.
func (mc *machine) opBackendCommands(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId,omitempty"`
		SessionID   string `json:"sessionId,omitempty"`
		Backend     string `json:"backend,omitempty"`
	}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
	}
	dir := ""
	if a.SessionID != "" {
		d, _, operr := mc.resolveSession(a.SessionID)
		if operr != nil {
			return nil, operr
		}
		dir = d
	} else if a.WorkspaceID != "" {
		w, ok := mc.workspaces.Get(a.WorkspaceID)
		if !ok {
			return nil, notFound("workspace")
		}
		dir = w.Path
	} else {
		return nil, opErrf("invalid", "workspaceId or sessionId is required")
	}
	back, operr := mc.backendArg(a.Backend)
	if operr != nil {
		return nil, operr
	}
	sessionID := a.SessionID
	switch {
	case sessionID != "" && a.Backend == "":
		back = mc.backFor(sessionID)
	case sessionID != "" && back != mc.backFor(sessionID):
		sessionID = "" // another agent's: only the folder is asked about
	}
	commander, ok := commanderOf(back)
	if !ok {
		return nil, opErrf("unsupported", "backend %s cannot list commands", back.ID())
	}
	commands, err := commander.ListCommands(ctx, dir, sessionID)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"commands": orEmpty(commands)}, nil
}

// opSessionCommand runs one slash command in one session (PROTOCOL.md §6).
// The gates run in this order — capability, the command existing, the
// template the caller reviewed being the one still on disk, the policy
// vetoes, the agent-escalation rule — because each later gate is only
// meaningful once the earlier ones held. Every refusal is audited with the
// command's name, origin and shell fact and never its arguments; so is the
// run itself.
func (mc *machine) opSessionCommand(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID       string               `json:"sessionId"`
		Name            string               `json:"name"`
		Arguments       string               `json:"arguments"`
		ClientMessageID string               `json:"clientMessageId,omitempty"`
		Attachments     []backend.Attachment `json:"attachments,omitempty"`
		TemplateHash    string               `json:"templateHash,omitempty"`
		Force           bool                 `json:"force,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if a.Name == "" {
		return nil, opErrf("invalid", "name is required")
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	back := mc.backFor(a.SessionID)
	commander, ok := commanderOf(back)
	if !ok {
		return nil, opErrf("unsupported", "backend %s cannot run commands", back.ID())
	}

	// The command's own record, resolved now: the listed entry plus its
	// template expanded with opencode's own argument substitution ($1..$n,
	// $ARGUMENTS, append-when-no-placeholder) — never trusted from a listing
	// the panel saw minutes ago, and never scanned from the bare template
	// alone (a snippet or a ref smuggled in through the arguments only
	// exists after substitution).
	command, expanded, operr := mc.resolveCommand(ctx, back, dir, a.SessionID, a.Name, a.Arguments)
	if operr != nil {
		return nil, operr
	}
	shellWord := shellWord(command.Shell)
	origin := string(command.Origin)

	refuse := func(code, format string, args ...any) (any, *link.OpError) {
		mc.audit.command(command.Name, origin, shellWord, "refused")
		mc.audit.refusal("session.command", fmt.Sprintf(format, args...))
		return nil, opErrf(code, format, args...)
	}

	// The template the panel confirmed is the template still on disk.
	if a.TemplateHash != "" && a.TemplateHash != command.TemplateHash {
		return refuse("conflict", "this command changed on the machine since it was reviewed; review it again")
	}

	// The expanded text is what opencode detects shell on and resolves
	// @files from — so it is what the gates read too. The listing's own
	// scan still decides the menu badge and the confirmation sheet (the
	// reviewable unit), but a gate that read only the template would miss
	// everything the arguments smuggle in.
	expandedShell, _, expandedRefs := backendopencode.ScanExpanded(expanded)
	gateShell := (command.Shell != nil && *command.Shell) || expandedShell
	gateRefs := append(append([]string{}, command.FileRefs...), expandedRefs...)

	// The raw-arguments safety net (M6): the gates read the text the
	// emulation expands, and the emulation is a pin against a probed
	// binary — if opencode's substitution drifts (a $` from the second
	// $ARGUMENTS, a new JS pattern), an expanded scan alone could pass a
	// construct the server would actually run. Under the denied policy the
	// raw arguments carrying any substitution marker are refused outright:
	// the emulation's blind spot must never be the run's green light.
	if !mc.pol.CommandShellAllowed() {
		for _, marker := range []string{"!`", "$`", "$'"} {
			if strings.Contains(a.Arguments, marker) {
				return refuse("forbidden", "these arguments carry the substitution marker %q, and this machine denies command shell", marker)
			}
		}
	}

	// The commandShell veto: a template that expands shell runs outside
	// every permission rule, so denied means refused — and so does unknown
	// (an MCP prompt, an ACP command: nobody has seen a template to scan),
	// which is what keeps MCP prompts and ACP commands off until opted in.
	if !mc.pol.CommandShellAllowed() && (command.Shell == nil || gateShell) {
		if command.Shell == nil {
			return refuse("forbidden", "this command's shell expansion is unknown, and this machine denies command shell")
		}
		return refuse("forbidden", "this command expands shell, and this computer denies command shell: pair it again to allow it")
	}

	// An @path reference in an ACP engine's command arguments can put the file in
	// the prompt, so a denied one would reach the transcript and the gateway's
	// logs with no ask (opencode 2.6.0 does not expand @file).
	// The built-in secret list, the owner's and the .env files (a prompt is not a
	// screen: what lands there reaches the model) — checked whether or not the
	// shell policy allowed the run.
	for _, ref := range gateRefs {
		if refusedRef(mc, dir, ref) {
			return refuse("forbidden", "this command reads %q, which this computer does not put into a prompt", ref)
		}
	}

	// The agent-escalation gate (rev1 §3.1, corrected against the real
	// binary): opencode picks the run's agent as the command's own `agent:`
	// frontmatter whenever one is set — whatever agent this process sends
	// along is ignored in that case. Overriding is therefore impossible, so
	// an escalation is refused outright rather than rewritten: a repo
	// command naming a more permissive agent than the session's overlay mode
	// never runs there, subtask or not (a subtask's child would additionally
	// run unsupervised in the other agent).
	sessionMode := ""
	if s, err := mc.backFor(a.SessionID).GetSession(ctx, dir, a.SessionID); err == nil {
		sessionMode = s.ModeID
	} else if command.Agent != "" {
		// L6: an unreadable mode must not fail the escalation check open —
		// a command naming an agent is refused rather than gated on an
		// empty mode.
		return refuse("forbidden", "the session's mode could not be read, and this command names agent %q", command.Agent)
	}
	if command.Subtask && !mc.pol.BackgroundSubagentsAllowed() {
		// A subtask command spawns a subagent, and opencode 2 only has background ones.
		return refuse("forbidden", "this command runs as a subagent, and this machine has subagents turned off (galopin policy set --no-background-subagents)")
	}
	escalating := overlayModeWinsAgent(sessionMode, command.Agent)
	if escalating {
		if command.Subtask {
			return refuse("forbidden", "this command runs in agent %q as a subtask, and this session is in the more restrictive mode %q", command.Agent, sessionMode)
		}
		return refuse("forbidden", "this command names agent %q, which is more permissive than this session's mode %q", command.Agent, sessionMode)
	}
	// No escalation: the command's agent applies when it names one (that is
	// what opencode runs), else the session's own mode rides along for an
	// agentless command (the 2026-09-26 plan's step 5).
	agent := command.Agent
	if agent == "" {
		agent = sessionMode
	}

	// A command's own model: frontmatter can name a non-gateway provider,
	// which spends outside the enrolled account — the same gate setModel
	// applies, and the same answer.
	if command.Model != "" {
		if !mc.modelAllowed(ctx, back, dir, command.Model) {
			return refuse("forbidden", "this command pins model %q, which is not a gateway model, and this machine allows only the gateway's models", command.Model)
		}
	}

	// L5: the command's agent must be LISTED by the backend — the full
	// agent list including subagents — and its own configured model gets
	// the free-model gate. A listed agent with no model safely falls
	// through to the session's model (setModel already gates it); an
	// unlisted agent would answer "Agent not found" server-side anyway.
	if command.Agent != "" {
		agentModel, listed := "", false
		if lister, ok := mc.backFor(a.SessionID).(backend.AgentLister); ok {
			agentModel, listed = lister.AgentModels(ctx, dir)[command.Agent]
		}
		if !listed {
			return refuse("forbidden", "this command names agent %q, which this backend does not list", command.Agent)
		}
		if agentModel != "" {
			if !mc.modelAllowed(ctx, back, dir, agentModel) {
				return refuse("forbidden", "this command runs in agent %q, whose model %q is not a gateway model, and this machine allows only the gateway's models", command.Agent, agentModel)
			}
		}
	}

	if err := mc.checkTurn(ctx, back, dir, a.SessionID, a.Force); err != nil {
		return nil, backendErr(err)
	}
	mc.audit.command(command.Name, origin, shellWord, "run")
	run := backend.CommandRun{
		Name:            command.Name,
		Arguments:       a.Arguments,
		ClientMessageID: a.ClientMessageID,
		Attachments:     a.Attachments,
		TemplateHash:    a.TemplateHash,
		Agent:           agent,
	}
	if err := commander.RunCommand(ctx, dir, a.SessionID, run); err != nil {
		if errors.Is(err, backend.ErrSessionBusy) {
			return nil, opErrf("invalid", "%v", err)
		}
		return nil, backendErr(err)
	}
	return map[string]any{}, nil
}

// commanderOf reports the backend's commands capability as a usable
// Commander, or that it has none: both the advertised capability and the
// interface must hold, because a backend that claims commands without
// implementing the half would otherwise answer every call unsupported.
func commanderOf(back backend.Backend) (backend.Commander, bool) {
	if !back.Capabilities().Commands {
		return nil, false
	}
	commander, ok := back.(backend.Commander)
	return commander, ok
}

// resolveCommand answers the run path's command record plus its template
// expanded with the caller's arguments. Backends whose commands carry
// server-side templates resolve both halves; the rest (ACP has nothing to
// expand) resolve the listing and gate from it.
func (mc *machine) resolveCommand(ctx context.Context, back backend.Backend, dir, sessionID, name, arguments string) (backend.Command, string, *link.OpError) {
	commander, ok := commanderOf(back)
	if !ok {
		return backend.Command{}, "", opErrf("unsupported", "backend %s cannot run commands", back.ID())
	}
	if resolver, ok := commander.(backend.CommanderResolver); ok {
		resolved, err := resolver.ResolveCommand(ctx, dir, sessionID, name, arguments)
		if err != nil {
			if errors.Is(err, backend.ErrCommandNotFound) {
				return backend.Command{}, "", opErrf("not_found", "no command named %q here", name)
			}
			return backend.Command{}, "", backendErr(err)
		}
		return resolved.Command, resolved.Expanded, nil
	}
	commands, err := commander.ListCommands(ctx, dir, sessionID)
	if err != nil {
		return backend.Command{}, "", backendErr(err)
	}
	for i := range commands {
		if commands[i].Name == name {
			// L7: without a resolver the raw arguments ARE the expansion —
			// the gates scan them (fileDeny and shell), whatever the shell
			// policy.
			return commands[i], arguments, nil
		}
	}
	return backend.Command{}, "", opErrf("not_found", "no command named %q here", name)
}

// shellWord names the command's shell fact for the audit row: true, false,
// or unknown — never the snippets themselves.
func shellWord(shell *bool) string {
	switch {
	case shell == nil:
		return "unknown"
	case *shell:
		return "true"
	default:
		return "false"
	}
}

// overlayModeWinsAgent is the agent-escalation gate's decision (rev1 §3.1,
// corrected twice: first against the real binary, which runs cmd.agent
// whenever one is set (overriding is impossible), and then against its
// live mode listing, which orders [build, plan] — list order is not a
// restrictiveness scale, so the gate reads none. Any named agent differing
// from the session's overlay mode refuses: the session's mode can only be
// changed by setMode, never smuggled in by a command. A command that names
// no agent, or the session's own mode, is not an escalation — the overlay
// (or nothing) rides along exactly as before.
func overlayModeWinsAgent(sessionMode, cmdAgent string) bool {
	return sessionMode != "" && cmdAgent != "" && cmdAgent != sessionMode
}

// orEmpty turns a nil slice into an empty one. Go marshals nil as null, and
// PROTOCOL.md types every list as an array: Cerea's strict parsing either
// rejects a null or crashes on it, as the first end-to-end runs showed.
func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

// opFiles answers the read-only explorer's ops (PROTOCOL.md §9.3). They are
// machine ops: handled before any backend, confined by os.Root to the
// workspace's directory.
func (mc *machine) opFiles(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId"`
		Path        string `json:"path"`
		Ignored     *bool  `json:"ignored"`
		Offset      int64  `json:"offset"`
		Length      int64  `json:"length"`
		As          string `json:"as"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	w, ok := mc.workspaces.Get(a.WorkspaceID)
	if !ok {
		return nil, notFound("workspace")
	}
	var (
		res any
		err error
	)
	switch op {
	case "files.list":
		res, err = mc.files.List(ctx, w.Path, a.Path, a.Ignored == nil || *a.Ignored)
	case "files.stat":
		var e files.Entry
		e, err = mc.files.Stat(w.Path, a.Path)
		res = map[string]any{"entry": e}
	case "files.read":
		res, err = mc.files.Read(w.Path, a.Path, a.Offset, a.Length, a.As)
	case "files.download":
		res, err = mc.files.ReadBytes(w.Path, a.Path, a.Offset, a.Length)
	case "files.status":
		res, err = mc.files.Status(ctx, w.Path)
	}
	if err != nil {
		return nil, filesErr(err)
	}
	return res, nil
}

// opFilesSearch answers files.find, files.grep, files.watch and files.unwatch
// (PROTOCOL.md §9.3, ADR 0135). Confined like the explorer: the deny list,
// os.Root. Search never returns a path or a line from a
// deny-listed file; a watch never announces one.
func (mc *machine) opFilesSearch(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID   string   `json:"workspaceId"`
		Query         string   `json:"query"`
		Pattern       string   `json:"pattern"`
		Regex         bool     `json:"regex"`
		CaseSensitive bool     `json:"caseSensitive"`
		Glob          string   `json:"glob"`
		Limit         int      `json:"limit"`
		Paths         []string `json:"paths"`
		WatchID       string   `json:"watchId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if op == "files.unwatch" {
		mc.watcher.Unwatch(a.WatchID)
		return map[string]any{}, nil
	}
	w, ok := mc.workspaces.Get(a.WorkspaceID)
	if !ok {
		return nil, notFound("workspace")
	}
	var (
		res any
		err error
	)
	switch op {
	case "files.find":
		res, err = mc.files.Find(ctx, w.Path, a.Query, a.Limit)
	case "files.grep":
		res, err = mc.files.Grep(ctx, w.Path, files.GrepOptions{Pattern: a.Pattern, Regex: a.Regex, CaseSensitive: a.CaseSensitive, Glob: a.Glob, Limit: a.Limit})
	case "files.watch":
		res, err = mc.watcher.Watch(w.ID, w.Path, a.WatchID, a.Paths)
	}
	if err != nil {
		return nil, filesErr(err)
	}
	return res, nil
}

// filesChanged publishes one debounced files.changed notice (PROTOCOL.md §9.5).
func (mc *machine) filesChanged(workspaceID string, paths []string, overflow bool) {
	if mc.lnk == nil {
		return
	}
	ev := map[string]any{"kind": "files.changed", "paths": orEmpty(paths)}
	if overflow {
		ev["overflow"] = true
	}
	_ = mc.lnk.PublishNotice(map[string]string{"workspaceId": workspaceID}, ev)
}

// opFilesWrite answers files.write, the /code editor's save (PROTOCOL.md
// §9.3). The read side's confinement holds (os.Root, the deny list, no
// symlink followed). Every attempt that reaches a workspace is one audit
// line: the path, the size and the outcome, never the content.
func (mc *machine) opFilesWrite(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID  string  `json:"workspaceId"`
		Path         string  `json:"path"`
		Content      *string `json:"content"`
		Encoding     string  `json:"encoding"`
		BaseRevision *string `json:"baseRevision"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if a.Content == nil {
		return nil, opErrf("invalid", "content is required")
	}
	w, ok := mc.workspaces.Get(a.WorkspaceID)
	if !ok {
		return nil, notFound("workspace")
	}
	body, err := files.DecodeContent(*a.Content, a.Encoding)
	if err == nil {
		err = mc.refuseOwn(w.Path, a.Path)
	}
	if err == nil {
		var entry files.Entry
		entry, err = mc.files.Write(w.Path, a.Path, body, a.BaseRevision)
		if err == nil {
			mc.audit.fileWrite(w.ID, a.Path, len(body), "ok")
			return map[string]any{"entry": entry}, nil
		}
	}
	operr := filesErr(err)
	size := len(body)
	if body == nil {
		size = len(*a.Content) // refused before decoding: what was sent
	}
	mc.audit.fileWrite(w.ID, a.Path, size, operr.Code)
	return nil, operr
}

// opFilesDelete answers files.delete (PROTOCOL.md §9.3): the change review's
// revert of a file the agent created. The same confinement and deny list as
// files.write, one audit line.
func (mc *machine) opFilesDelete(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID  string  `json:"workspaceId"`
		Path         string  `json:"path"`
		BaseRevision *string `json:"baseRevision"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	w, ok := mc.workspaces.Get(a.WorkspaceID)
	if !ok {
		return nil, notFound("workspace")
	}
	err := mc.refuseOwn(w.Path, a.Path)
	if err == nil {
		err = mc.files.Delete(w.Path, a.Path, a.BaseRevision)
	}
	if err != nil {
		operr := filesErr(err)
		mc.audit.fileDelete(w.ID, a.Path, operr.Code)
		return nil, operr
	}
	mc.audit.fileDelete(w.ID, a.Path, "ok")
	return map[string]any{}, nil
}

// refuseOwn is the error for a change to one of galopin's own folders or files,
// or to anything inside them: they are not workspace files, also when a
// workspace holds them. parts make the workspace-relative path; one the file
// layer refuses anyway is left to it.
func (mc *machine) refuseOwn(root string, parts ...string) error {
	abs := root
	for _, part := range parts {
		rel, err := files.CleanRel(part)
		if err != nil {
			return nil
		}
		abs = filepath.Join(abs, filepath.FromSlash(rel))
	}
	if !filesconn.IsOwn(mc.ownPaths, abs) {
		return nil
	}
	return fmt.Errorf("%w: galopin's own files are not changed from Cerea", files.ErrForbidden)
}

// opGit answers the small git panel's ops (PROTOCOL.md §9.3 git.*, ADR 0135).
// Anything that changes the repository (stage, unstage, commit, branch create
// and switch) is a write like files.write. Every write is one audit line: the op and the outcome, never a path, a message or a diff.
func (mc *machine) opGit(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string   `json:"workspaceId"`
		Path        string   `json:"path"`
		Paths       []string `json:"paths"`
		Staged      bool     `json:"staged"`
		Message     string   `json:"message"`
		Action      string   `json:"action"`
		Name        string   `json:"name"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	write := op == "git.stage" || op == "git.unstage" || op == "git.commit" ||
		(op == "git.branch" && (a.Action == "create" || a.Action == "switch"))
	w, ok := mc.workspaces.Get(a.WorkspaceID)
	if !ok {
		return nil, notFound("workspace")
	}
	var (
		res any
		err error
	)
	switch op {
	case "git.status":
		res, err = mc.files.GitStatus(ctx, w.Path)
	case "git.diff":
		res, err = mc.files.GitDiff(ctx, w.Path, a.Path, a.Staged)
	case "git.stage":
		if err = mc.files.GitStage(ctx, w.Path, a.Paths); err == nil {
			res = map[string]any{}
		}
	case "git.unstage":
		if err = mc.files.GitUnstage(ctx, w.Path, a.Paths); err == nil {
			res = map[string]any{}
		}
	case "git.commit":
		res, err = mc.files.GitCommit(ctx, w.Path, a.Message)
	case "git.branch":
		res, err = mc.files.GitBranch(ctx, w.Path, a.Action, a.Name)
	}
	if err != nil {
		operr := filesErr(err)
		if write {
			mc.audit.gitOp(w.ID, op, operr.Code)
		}
		return nil, operr
	}
	if write {
		mc.audit.gitOp(w.ID, op, "ok")
	}
	return res, nil
}

// opFilesUpload answers the chunked upload's ops (PROTOCOL.md §9.3):
// files.upload.begin / .chunk / .commit / .abort. The same confinement and
// deny list as files.write; galopin appends the chunks to a hidden temp file next to the target
// and renames it into place at the commit. The audit has one line per upload
// (workspace, path, size, outcome), at its commit or refusal, never a byte.
func (mc *machine) opFilesUpload(op string, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string  `json:"workspaceId"`
		Dir         string  `json:"dir"`
		Path        string  `json:"path"`
		Size        int64   `json:"size"`
		Overwrite   bool    `json:"overwrite"`
		Mkdirs      bool    `json:"mkdirs"`
		UploadID    string  `json:"uploadId"`
		Offset      int64   `json:"offset"`
		Content     *string `json:"content"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	switch op {
	case "files.upload.begin":
		w, ok := mc.workspaces.Get(a.WorkspaceID)
		if !ok {
			return nil, notFound("workspace")
		}
		var id string
		err := mc.refuseOwn(w.Path, a.Dir, a.Path)
		if err == nil {
			id, err = mc.files.UploadBegin(w.Path, a.Dir, a.Path, a.Size, a.Overwrite, a.Mkdirs)
		}
		if err != nil {
			operr := filesErr(err)
			mc.audit.fileUpload(w.ID, a.Dir, a.Path, int(a.Size), operr.Code)
			return nil, operr
		}
		mc.uploadMeta.Store(id, [3]string{w.ID, a.Dir, a.Path})
		return map[string]any{"uploadId": id}, nil
	case "files.upload.chunk":
		if a.Content == nil {
			return nil, opErrf("invalid", "content is required")
		}
		received, err := mc.files.UploadChunk(a.UploadID, a.Offset, *a.Content)
		if err != nil {
			return nil, filesErr(err)
		}
		return map[string]any{"received": received}, nil
	case "files.upload.commit":
		meta, _ := mc.uploadMeta.LoadAndDelete(a.UploadID)
		m, _ := meta.([3]string)
		var (
			entry files.Entry
			err   error
		)
		// Asked again: the folders may lead elsewhere since the upload began.
		if w, ok := mc.workspaces.Get(m[0]); ok {
			err = mc.refuseOwn(w.Path, m[1], m[2])
		}
		if err == nil {
			entry, err = mc.files.UploadCommit(a.UploadID)
		} else {
			mc.files.UploadAbort(a.UploadID)
		}
		if err != nil {
			operr := filesErr(err)
			mc.audit.fileUpload(m[0], m[1], m[2], 0, operr.Code)
			return nil, operr
		}
		mc.audit.fileUpload(m[0], m[1], m[2], int(entry.Size), "ok")
		return map[string]any{"entry": entry}, nil
	default: // files.upload.abort
		mc.files.UploadAbort(a.UploadID)
		mc.uploadMeta.Delete(a.UploadID)
		return map[string]any{}, nil
	}
}

// opFilesZip answers the folder download's ops (PROTOCOL.md §9.3):
// files.zip.begin (the pre-walk and the caps), files.zip.read (the next bytes
// of the streamed zip) and files.zip.abort.
func (mc *machine) opFilesZip(op string, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId"`
		Path        string `json:"path"`
		ZipID       string `json:"zipId"`
		Length      int64  `json:"length"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	switch op {
	case "files.zip.begin":
		w, ok := mc.workspaces.Get(a.WorkspaceID)
		if !ok {
			return nil, notFound("workspace")
		}
		info, err := mc.files.ZipBegin(w.Path, a.Path)
		if err != nil {
			return nil, filesErr(err)
		}
		return info, nil
	case "files.zip.read":
		chunk, err := mc.files.ZipRead(a.ZipID, a.Length)
		if err != nil {
			return nil, filesErr(err)
		}
		return chunk, nil
	default:
		mc.files.ZipAbort(a.ZipID)
		return map[string]any{}, nil
	}
}

func filesErr(err error) *link.OpError {
	var hook *files.HookError
	if errors.As(err, &hook) {
		reason := "failed"
		if hook.Timeout {
			reason = "timeout"
		}
		return &link.OpError{Code: "invalid", Message: hook.Message, Details: map[string]any{"reason": reason, "output": hook.Output}}
	}
	var offset *files.ChunkOffsetError
	if errors.As(err, &offset) {
		return &link.OpError{Code: "invalid", Message: strings.TrimPrefix(offset.Error(), "invalid: "), Details: map[string]any{"received": offset.Received}}
	}
	var conflict *files.ConflictError
	if errors.As(err, &conflict) {
		return &link.OpError{
			Code:    "conflict",
			Message: strings.TrimPrefix(conflict.Error(), "conflict: "),
			Details: map[string]any{"revision": conflict.Revision},
		}
	}
	msg := err.Error()
	for _, code := range []error{files.ErrInvalid, files.ErrForbidden, files.ErrNotFound, files.ErrTooLarge} {
		if errors.Is(err, code) {
			return &link.OpError{Code: code.Error(), Message: strings.TrimPrefix(msg, code.Error()+": ")}
		}
	}
	return opErrf("unavailable", "%v", err)
}

// opTerminal answers terminal.* (PROTOCOL.md §9.3). Like opFiles, these are
// machine ops handled before any backend switch, confined by policy first:
// denied outright when the machine has terminals off (`policy set --no-terminal`, or an older pairing).
func (mc *machine) opTerminal(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	if !mc.pol.TerminalAllowed() {
		mc.audit.refusal(op, "terminal denied by machine policy")
		return nil, opErrf("forbidden", "terminals are off on this computer: pair it again to use a terminal here")
	}
	switch op {
	case "terminal.list":
		return mc.opTerminalList(args)
	case "terminal.open":
		return mc.opTerminalOpen(args)
	case "terminal.attach":
		return mc.opTerminalAttach(args)
	case "terminal.detach":
		return mc.opTerminalDetach(args)
	case "terminal.resize":
		return mc.opTerminalResize(args)
	case "terminal.rename":
		return mc.opTerminalRename(args)
	case "terminal.close":
		return mc.opTerminalClose(ctx, args)
	default:
		return nil, opErrf("unsupported", "unknown op %q", op)
	}
}

func (mc *machine) opTerminalList(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId,omitempty"`
	}
	if len(args) > 0 {
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
	}
	return map[string]any{"terminals": orEmpty(mc.terminals.List(a.WorkspaceID))}, nil
}

func (mc *machine) opTerminalOpen(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string `json:"workspaceId"`
		Cwd         string `json:"cwd,omitempty"`
		Cols        int    `json:"cols"`
		Rows        int    `json:"rows"`
		Title       string `json:"title,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	w, ok := mc.workspaces.Get(a.WorkspaceID)
	if !ok {
		return nil, notFound("workspace")
	}
	title := a.Title
	if title == "" {
		title = w.Name
	}
	t, err := mc.terminals.Open(terminal.OpenConfig{
		WorkspaceID: w.ID, WorkspaceRoot: w.Path, Cwd: a.Cwd, Cols: a.Cols, Rows: a.Rows, Title: title,
		OnOutput: mc.terminalOutput, OnNotice: mc.terminalNotice,
	}, mc.pol.EffectiveMaxTerminals())
	if err != nil {
		if errors.Is(err, terminal.ErrTooMany) {
			return nil, opErrf("invalid", "%v", err)
		}
		if errors.Is(err, terminal.ErrInvalidCwd) {
			mc.audit.refusal("terminal.open", err.Error())
			return nil, opErrf("invalid", "%v", err)
		}
		return nil, backendErr(err)
	}
	snap := t.Snapshot()
	mc.audit.terminalOpen(snap.ID, snap.Cwd, snap.Shell)
	mc.terminalStateNotice(snap)
	return map[string]any{"terminal": snap}, nil
}

func (mc *machine) opTerminalAttach(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		TerminalID string `json:"terminalId"`
		Channel    string `json:"channel"`
		From       *int64 `json:"from,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if a.Channel == "" {
		return nil, opErrf("invalid", "channel is required")
	}
	t, err := mc.terminals.Get(a.TerminalID)
	if err != nil {
		return nil, notFound("terminal")
	}
	from, reset, prelude, snap := t.Attach(a.Channel, a.From)
	mc.mu.Lock()
	mc.channelTerminal[a.Channel] = a.TerminalID
	mc.mu.Unlock()
	result := map[string]any{"terminal": snap, "from": from, "reset": reset}
	if reset {
		result["prelude"] = base64.StdEncoding.EncodeToString(prelude)
		t.Nudge()
	}
	return result, nil
}

func (mc *machine) opTerminalDetach(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		TerminalID string `json:"terminalId"`
		Channel    string `json:"channel"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	t, err := mc.terminals.Get(a.TerminalID)
	if err != nil {
		return nil, notFound("terminal")
	}
	_ = t.Detach(a.Channel)
	mc.mu.Lock()
	delete(mc.channelTerminal, a.Channel)
	mc.mu.Unlock()
	return map[string]any{}, nil
}

func (mc *machine) opTerminalResize(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		TerminalID string `json:"terminalId"`
		Cols       int    `json:"cols"`
		Rows       int    `json:"rows"`
		Claim      *bool  `json:"claim,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	t, err := mc.terminals.Get(a.TerminalID)
	if err != nil {
		return nil, notFound("terminal")
	}
	claim := a.Claim == nil || *a.Claim
	applied, err := t.Resize(a.Cols, a.Rows, claim)
	if err != nil {
		return nil, backendErr(err)
	}
	return map[string]any{"applied": applied}, nil
}

func (mc *machine) opTerminalRename(args json.RawMessage) (any, *link.OpError) {
	var a struct {
		TerminalID string `json:"terminalId"`
		Title      string `json:"title"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	t, err := mc.terminals.Get(a.TerminalID)
	if err != nil {
		return nil, notFound("terminal")
	}
	t.Rename(a.Title)
	snap := t.Snapshot()
	mc.terminalStateNotice(snap)
	return map[string]any{"terminal": snap}, nil
}

func (mc *machine) opTerminalClose(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		TerminalID string `json:"terminalId"`
		Force      bool   `json:"force,omitempty"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	t, err := mc.terminals.Get(a.TerminalID)
	if err != nil {
		return nil, notFound("terminal")
	}
	if t.State() == terminal.StateExited {
		// Already dead: signaling it again is a no-op, and the caller (the
		// UI's Close/Remove on an exited tab) means "gone for good", not
		// "kept until ExitRetention expires" — so drop it from the registry
		// right away instead of leaving it for terminal.list to keep showing.
		_ = mc.terminals.Remove(a.TerminalID)
	} else {
		t.Close(a.Force)
	}
	mc.audit.terminalClose(a.TerminalID)
	return map[string]any{}, nil
}

// terminalOutput and terminalNotice are the callbacks every terminal.Open
// gets (terminal.OutputFunc / terminal.NoticeFunc): deliver to the link, or
// drop when there is none yet (a test machine that never called
// AttachLink).
func (mc *machine) terminalOutput(terminalID, channel string, offset uint64, payload []byte) {
	if mc.lnk == nil {
		return
	}
	_ = mc.lnk.SendTerminalOutput(channel, offset, payload)
}

func (mc *machine) terminalNotice(terminalID string, n terminal.Notice) {
	if mc.lnk != nil {
		_ = mc.lnk.PublishNotice(map[string]string{"terminalId": terminalID}, n)
	}
	if n.Kind == "terminal.exit" {
		mc.audit.terminalClose(terminalID)
	}
}

func (mc *machine) terminalStateNotice(snap terminal.Snapshot) {
	if mc.lnk == nil {
		return
	}
	_ = mc.lnk.PublishNotice(map[string]string{"terminalId": snap.ID}, terminal.Notice{Kind: "terminal.state", Terminal: &snap})
}

// opBrowserStage answers browser.stage and browser.unstage (PROTOCOL.md §10.7): the bytes of one
// conversation file the user approved sending to a page, written to a private folder under
// galopin's browser state so a tool that takes a path can name it. No workspace, no policy field:
// nothing here can write anywhere but that folder.
func (mc *machine) opBrowserStage(op string, args json.RawMessage) (any, *link.OpError) {
	if mc.stager == nil {
		return nil, opErrf("unavailable", "this machine has no browser staging folder")
	}
	var a struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		Size   int64  `json:"size"`
		SHA256 string `json:"sha256"`
		Offset int64  `json:"offset"`
		Data   string `json:"data"`
		Path   string `json:"path"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	fromErr := func(err error) *link.OpError {
		var se *browserstage.Error
		if errors.As(err, &se) {
			return opErrf(se.Code, "%s", se.Msg)
		}
		return opErrf("unavailable", "%v", err)
	}
	if op == "browser.unstage" {
		removed, err := mc.stager.Remove(a.ID)
		if err != nil {
			return nil, fromErr(err)
		}
		return map[string]any{"removed": removed}, nil
	}
	if op == "browser.stageShared" {
		if mc.sharedFiles == nil {
			return nil, opErrf("unavailable", "this machine shares no folders")
		}
		f, size, name, err := mc.sharedFiles.OpenShared(a.Path)
		if err != nil {
			mc.audit.browserStage(filepath.Base(a.Path), 0, "refused")
			return nil, opErrf("forbidden", "%v", err)
		}
		res, err := mc.stager.PutFile(a.ID, f, size, name)
		if err != nil {
			mc.audit.browserStage(name, size, fromErr(err).Code)
			return nil, fromErr(err)
		}
		mc.audit.browserStage(name, size, "ok")
		return res, nil
	}
	res, err := mc.stager.Put(browserstage.Chunk{ID: a.ID, Name: a.Name, Size: a.Size, SHA256: a.SHA256, Offset: a.Offset, Data: a.Data})
	if err != nil {
		mc.audit.browserStage(a.Name, a.Size, fromErr(err).Code)
		return nil, fromErr(err)
	}
	if res.Complete {
		mc.audit.browserStage(a.Name, a.Size, "ok")
	}
	return res, nil
}
