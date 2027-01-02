package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"galopin/internal/backend"
)

// Compile-time check: Backend must satisfy the floor interface. Of the
// optional capability interfaces only Differ applies (diffs.go, galopin's own
// snapshots); ACP has no wire message for Childrener/Compactor (PROTOCOL.md §2).
var _ backend.Backend = (*Backend)(nil)

// maxListPages bounds session/list pagination: an agent with a very long
// history is listed to this depth (newest first, as agents return them).
const maxListPages = 20

func (b *Backend) ListSessions(ctx context.Context, workspaceDir string) ([]backend.Session, error) {
	out, _, err := b.ListSessionsComplete(ctx, workspaceDir)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// ListsFromMemory implements backend.MemoryLister.
func (b *Backend) ListsFromMemory() bool {
	b.infoMu.Lock()
	defer b.infoMu.Unlock()
	return !b.agentCaps.sessionList
}

// ListSessionsComplete implements backend.CompleteLister.
func (b *Backend) ListSessionsComplete(ctx context.Context, workspaceDir string) ([]backend.Session, bool, error) {
	b.infoMu.Lock()
	canList := b.agentCaps.sessionList
	b.infoMu.Unlock()
	complete := true
	if canList {
		conn, err := b.currentConn()
		if err != nil {
			return b.held(workspaceDir), false, err
		}
		// session/list is filtered by cwd by the agent and paged by cursor
		// (session-list.md). The agent's filter is not trusted alone: a cwd that
		// differs (a trailing slash, another workspace) is dropped here too.
		cursor := ""
		for page := 0; page < maxListPages; page++ {
			params := map[string]any{"cwd": workspaceDir}
			if cursor != "" {
				params["cursor"] = cursor
			}
			callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
			raw, err := conn.call(callCtx, "session/list", params)
			cancel()
			if err != nil {
				if page > 0 {
					complete = false // a later page failing keeps what was listed
					break
				}
				return b.held(workspaceDir), false, fmt.Errorf("acp: session/list: %w", err)
			}
			var m map[string]any
			if err := json.Unmarshal(raw, &m); err != nil {
				return b.held(workspaceDir), false, fmt.Errorf("acp: session/list: parsing response: %w", err)
			}
			for _, sm := range asMaps(getSlice(m, "sessions")) {
				id := getStr(sm, "sessionId", "id")
				if id == "" || !sameDir(getStr(sm, "cwd"), workspaceDir) {
					continue
				}
				st, ok := b.reg.getOrCreateListed(id, workspaceDir)
				if !ok {
					continue
				}
				st.mu.Lock()
				if st.title == "" {
					st.title = getStr(sm, "title")
				}
				// A terminal's turn moves a session galopin holds too.
				if t, exact := listedChange(sm); !t.IsZero() && !st.busy && (!st.active || exact && t.After(st.updatedAt)) {
					st.updatedAt = t
					if !st.loaded {
						st.createdAt = t // the agent gives only the last activity
					}
				}
				st.mu.Unlock()
			}
			cursor = getStr(m, "nextCursor")
			if cursor == "" {
				break
			}
			if page == maxListPages-1 {
				complete = false
			}
		}
	}
	// Whether or not session/list is advertised, the answer is built from
	// this process's own registry: for an agent without "list", that
	// registry (populated by CreateSession/session/load) is the only
	// source of truth this backend has (PROTOCOL.md/the task: "else keep
	// an in-memory registry per cwd").
	return b.held(workspaceDir), complete, nil
}

// held is this process's own sessions of a workspace, subagents apart.
func (b *Backend) held(workspaceDir string) []backend.Session {
	var out []backend.Session
	for _, st := range b.reg.list(workspaceDir) {
		st.mu.Lock()
		if st.parentID != "" { // a subagent is listed under its parent (Children), never alone
			st.mu.Unlock()
			continue
		}
		out = append(out, b.toSession(st))
		st.mu.Unlock()
	}
	return out
}

func sameDir(a, b string) bool {
	return filepath.Clean(a) == filepath.Clean(b)
}

// unknownSession is a session this adapter does not hold.
type unknownSession string

func (id unknownSession) Error() string { return fmt.Sprintf("acp: unknown session %q", string(id)) }

func (unknownSession) Is(target error) bool { return target == backend.ErrSessionNotFound }

func (b *Backend) GetSession(ctx context.Context, workspaceDir, sessionID string) (backend.Session, error) {
	st, ok := b.reg.get(sessionID)
	if !ok {
		return backend.Session{}, unknownSession(sessionID)
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	return b.toSession(st), nil
}

func (b *Backend) CreateSession(ctx context.Context, workspaceDir string, opts backend.CreateSessionOptions) (backend.Session, error) {
	conn, err := b.currentConn()
	if err != nil {
		return backend.Session{}, err
	}
	callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
	defer cancel()
	servers, ep := b.mcpServers()
	newParams := map[string]any{"cwd": workspaceDir, "mcpServers": servers}
	if meta := b.sessionMeta(workspaceDir); len(meta) > 0 {
		newParams["_meta"] = meta
	}
	raw, err := b.callOpen(callCtx, conn, "session/new", workspaceDir, newParams)
	if err != nil {
		if ep != nil {
			ep.Revoke()
		}
		return backend.Session{}, b.hintErr(fmt.Errorf("acp: session/new: %w", err))
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return backend.Session{}, fmt.Errorf("acp: session/new: parsing response: %w", err)
	}
	id := getStr(m, "sessionId")
	if id == "" {
		if ep != nil {
			ep.Revoke()
		}
		return backend.Session{}, fmt.Errorf("acp: session/new: response carried no sessionId")
	}
	if b.startClean(id) {
		// An id given out again. goose 1.63 keeps an id it closed
		// closed: session/new answers, and every prompt is then refused with "Session
		// not found" until the session is loaded.
		b.infoMu.Lock()
		canLoad := b.agentCaps.loadSession
		b.infoMu.Unlock()
		if canLoad {
			newParams["sessionId"] = id
			loaded, err := b.callOpen(callCtx, conn, "session/load", workspaceDir, newParams)
			if err != nil {
				if ep != nil {
					ep.Revoke()
				}
				return backend.Session{}, b.hintErr(fmt.Errorf("acp: session/load: %w", err))
			}
			m = map[string]any{}
			if err := json.Unmarshal(loaded, &m); err != nil {
				return backend.Session{}, fmt.Errorf("acp: session/load: parsing response: %w", err)
			}
		}
	}
	cfg := parseSessionConfig(m, b.cfg.ModelProvider)
	curMode, curModel := cfg.modeID, cfg.modelID
	curMode = b.assertMode(ctx, id, curMode)
	b.reg.setCaps(workspaceDir, workspaceCaps{modes: b.visibleModes(cfg.modes), models: cfg.models})

	st := b.reg.getOrCreate(id, workspaceDir)
	st.mu.Lock()
	st.loaded = true
	st.active = true
	st.seenAt = time.Now()
	st.title = opts.Title
	st.modeID = curMode
	st.modelID = curModel
	st.agentProvider, st.agentModel, st.pinnedOn = cfg.providerID, curModel, nil
	st.modeConfigID, st.modelConfigID = cfg.modeConfigID, cfg.modelConfigID
	st.effortConfigID, st.effortNow, st.effortValues = cfg.effortConfigID, cfg.effortID, cfg.effortValues
	st.spawnedBy = opts.SpawnedBy
	st.mu.Unlock()
	b.adoptMCP(st, ep)
	b.syncEffort(ctx, workspaceDir, st)

	// "plan" and "build" are not sent to an engine with no mode of that name: they are
	// then the permission mode's business (LacksMode).
	word := isModeWord(opts.ModeID) && !hasMode(b.visibleModes(cfg.modes), opts.ModeID)
	if opts.ModeID != "" && opts.ModeID != curMode && !word {
		if _, err := b.SetMode(ctx, workspaceDir, id, opts.ModeID); err != nil {
			b.cfg.Logf("acp: session/new: setting initial mode %q: %v", opts.ModeID, err)
		}
	}
	if opts.ModelID != "" && opts.ModelID != curModel {
		if _, err := b.SetModel(ctx, workspaceDir, id, opts.ModelID); err != nil {
			b.cfg.Logf("acp: session/new: setting initial model %q: %v", opts.ModelID, err)
		}
	} else {
		b.keepModel(id, curModel)
	}
	return b.GetSession(ctx, workspaceDir, id)
}

// startClean is for an id the engine has just given to a new session: when it
// was another's, nothing of that one stays under it. It says whether it was.
func (b *Backend) startClean(id string) bool {
	old, _ := b.reg.get(id)
	revived := b.reg.revive(id)
	// a Plan kept under this id was another session's
	b.sels.forget(id)
	// a level chosen under this id was another session's
	b.reg.efforts.set(id, "")
	b.reg.models.set(id, "")
	if st, ok := b.reg.get(id); ok { // early notifications of the new one
		st.mu.Lock()
		st.effort = ""
		st.mu.Unlock()
	}
	if !revived {
		return false
	}
	gone := []string{id}
	if old != nil {
		old.mu.Lock()
		ep, kids := old.mcp, slices.Clone(old.children)
		old.mu.Unlock()
		if ep != nil {
			ep.Revoke()
		}
		for _, k := range kids {
			b.reg.delete(k)
		}
		gone = append(gone, kids...)
	}
	b.att.Forget(id)
	b.sels.forget(gone...)
	b.diffs.Forget(id)
	return true
}

// RenameSession is best effort: ACP has no rename/set-title method, so the
// title lives only in this process's overlay (PROTOCOL.md/the task).
func (b *Backend) RenameSession(ctx context.Context, workspaceDir, sessionID, title string) (backend.Session, error) {
	st, ok := b.reg.get(sessionID)
	if !ok {
		return backend.Session{}, unknownSession(sessionID)
	}
	st.mu.Lock()
	st.title = title
	st.updatedAt = time.Now()
	sess := b.toSession(st)
	st.mu.Unlock()
	return sess, nil
}

// DeleteSession deletes the session in the agent and only then forgets it here:
// session/delete where advertised, else the engine's own extension method, else
// backend.ErrDeleteUnsupported. On any error the session stays tracked and usable.
func (b *Backend) DeleteSession(ctx context.Context, workspaceDir, sessionID string) error {
	if err := b.deleteInAgent(ctx, sessionID); err != nil {
		return err
	}
	var kids []string
	if st, ok := b.reg.get(sessionID); ok {
		st.mu.Lock()
		ep := st.mcp
		kids = append(kids, st.children...)
		st.mu.Unlock()
		if ep != nil {
			ep.Revoke()
		}
	}
	if issuer := b.mcpIssuer(); issuer != nil {
		issuer.RevokeSession(sessionID)
	}
	b.reg.delete(sessionID)
	b.reg.efforts.set(sessionID, "")
	b.reg.models.set(sessionID, "")
	for _, k := range kids { // a subagent goes with its parent
		b.reg.delete(k)
	}
	b.att.Forget(sessionID)
	b.sels.forget(append(kids, sessionID)...)
	b.diffs.Forget(sessionID)
	return nil
}

// deleteInAgent returns nil only when the agent confirmed the session is gone.
func (b *Backend) deleteInAgent(ctx context.Context, sessionID string) error {
	b.infoMu.Lock()
	canClose := b.agentCaps.sessionClose
	canDelete := b.agentCaps.sessionDelete
	b.infoMu.Unlock()
	method := ""
	switch {
	case canDelete:
		method = "session/delete"
	case b.cfg.DeleteExtension:
		method = "_session/delete"
	default:
		return backend.ErrDeleteUnsupported
	}
	conn, err := b.currentConn()
	if err != nil {
		b.cfg.Logf("acp: %s %s: %v", method, sessionID, err)
		return backend.ErrDeleteNoAnswer
	}
	call := func(m string) error {
		callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
		defer cancel()
		_, err := conn.call(callCtx, m, map[string]any{"sessionId": sessionID})
		return err
	}
	// Close frees the agent's live resources (a failure is not the delete's). An
	// agent with the extension closes by itself, and needs the live session to
	// know what it saved, so it is not closed first.
	letGo, closed := b.cfg.DeleteExtension, false
	if canClose && !b.cfg.DeleteExtension {
		if err := call("session/close"); err == nil {
			letGo, closed = true, true
		} else if !isUnknownSession(err) {
			b.cfg.Logf("acp: session/close %s: %v", sessionID, err)
		}
	}
	err = call(method)
	if err == nil || isUnknownSession(err) {
		return nil
	}
	b.cfg.Logf("acp: %s %s: %v", method, sessionID, err)
	var re *rpcError
	answered := errors.As(err, &re) && !re.lost
	// With the extension nothing was closed first, so an agent that does not know
	// the method did nothing to the session.
	if answered && re.Code == -32601 && b.cfg.DeleteExtension {
		letGo = false
	}
	// The agent may hold the session no longer: the next prompt opens it again.
	if st, ok := b.reg.get(sessionID); ok && letGo {
		st.mu.Lock()
		// without a close, it may hold it still: offer the same endpoint then
		st.agentHolds = !closed && (st.agentHolds || st.active)
		st.active = false
		st.mu.Unlock()
	}
	switch {
	case !answered:
		return backend.ErrDeleteNoAnswer
	case re.Code == -32601:
		return backend.ErrDeleteUnsupported
	}
	return fmt.Errorf("the engine refused to delete the session: %s", re.text())
}

// isUnknownSession says the agent answered that it has no such session: ACP's
// -32002, or, as goose 1.63 (-32603, data "Session not found") and Vibe 3.1.3
// (-32603, data.details "Session not found: <id>") answer a delete, those words.
func isUnknownSession(err error) bool {
	var re *rpcError
	if !errors.As(err, &re) || re.lost {
		return false
	}
	return re.Code == -32002 || strings.HasPrefix(re.text(), "Session not found")
}

// Prompt sends session/prompt and returns as soon as it is on the wire
// (PROTOCOL.md/the task: async, matching opencode's prompt_async) — the
// turn's own completion arrives later, off awaitPromptResult, as a status
// event. It also synthesizes this turn's user Message/Part locally: found
// live, opencode's ACP mode never sends a user_message_chunk during a live
// prompt (only session/load's replay does), so the client's own request is
// the only source of truth for what the user actually said.
func (b *Backend) Prompt(ctx context.Context, workspaceDir, sessionID string, prompt backend.Prompt) error {
	if b.hiddenCommandIn(prompt.Text) {
		return fmt.Errorf("acp: that command is not available here")
	}
	return b.prompt(ctx, workspaceDir, sessionID, prompt, false)
}

func (b *Backend) prompt(ctx context.Context, workspaceDir, sessionID string, prompt backend.Prompt, fromQueue bool) error {
	conn, err := b.currentConn()
	if err != nil {
		return err
	}
	st, ok := b.reg.getOrCreateListed(sessionID, workspaceDir)
	if !ok { // deleted: reading or prompting it must not bring it back
		return unknownSession(sessionID)
	}

	// A session found by session/list, or one the agent forgot in a restart,
	// is reopened (resume where advertised) before it can be prompted.
	st.mu.Lock()
	child := st.parentID != ""
	st.mu.Unlock()
	if child {
		return fmt.Errorf("acp: a subagent's session cannot be prompted: it belongs to its parent's turn")
	}
	st.mu.Lock()
	st.usedAt = time.Now() // keeps closeIfIdle off it
	st.mu.Unlock()
	b.forgetIfChanged(ctx, workspaceDir, st)
	st.mu.Lock()
	needOpen := !st.active && !st.busy
	st.mu.Unlock()
	if needOpen {
		if err := b.openSession(ctx, workspaceDir, st, false); err != nil {
			return err
		}
	}

	st.mu.Lock()
	idle := !st.busy && !st.rewinding && (fromQueue || !st.draining)
	st.mu.Unlock()
	if idle { // a held prompt is checked when it goes out
		if err := b.pinProvider(ctx, workspaceDir, st); err != nil {
			return err
		}
		if err := b.restoreChoices(ctx, workspaceDir, st); err != nil {
			b.cfg.Logf("acp: session %s: %v", sessionID, err)
			return backend.NotSentError("This session could not be put back on the mode and model it had, so nothing was sent.")
		}
		if b.cfg.ListedOnly {
			if err := b.pinModel(ctx, workspaceDir, st); err != nil {
				b.cfg.Logf("acp: session %s: %v", sessionID, err)
				if errors.Is(err, errModelGone) {
					return backend.NotSentError("This session's model is no longer available, so nothing was sent. Choose another model.")
				}
				return backend.NotSentError("This session could not be put on one of this computer's models, so nothing was sent.")
			}
		}
	}

	st.mu.Lock()
	hidden := b.modeHidden(st.modeID)
	cur := st.modeID
	st.mu.Unlock()
	if hidden {
		now := b.assertMode(ctx, sessionID, cur)
		st.mu.Lock()
		st.modeID = now
		st.mu.Unlock()
		if b.cfg.PinProvider != "" && b.modeHidden(now) {
			return backend.NotSentError("This session could not be put back in a mode that asks, so nothing was sent.")
		}
	}

	st.mu.Lock()
	// A second prompt on a busy session would overwrite the turn ids the running turn's
	// updates are still arriving under (assistantMsgID, textPartID, ...) and forge its
	// state, so it waits its turn: it is held, announced as queued, and sent when the
	// turn ends (queue.go). ACP has no steering, so this is the nearest thing.
	// fromQueue is a prompt being sent off the queue, which has already waited.
	if !fromQueue && prompt.ClientMessageID != "" && slices.Contains(st.recentIDs, prompt.ClientMessageID) {
		st.mu.Unlock() // a retry of a prompt that already went out
		return nil
	}
	if !fromQueue && (st.busy || st.draining || st.rewinding || len(st.queue) > 0) {
		return b.enqueueLocked(workspaceDir, st, prompt)
	}
	if st.busy || st.rewinding {
		// a queued prompt never runs over a turn: the caller puts it back
		st.mu.Unlock()
		return backend.ErrSessionBusy
	}
	if prompt.ClientMessageID != "" {
		st.recentIDs = append(st.recentIDs, prompt.ClientMessageID)
		if len(st.recentIDs) > 32 {
			st.recentIDs = st.recentIDs[1:]
		}
	}
	st.draining = false // a drained prompt has the session now
	st.turn++
	turn := st.turn
	userMsgID := fmt.Sprintf("%s:t%d:user", sessionID, turn)
	st.userMsgID, st.userText, st.echoSeen = userMsgID, prompt.Text, false
	userPartID := userMsgID + ":text"
	st.assistantMsgID = fmt.Sprintf("%s:t%d:assistant", sessionID, turn)
	st.textPartID = st.assistantMsgID + ":text"
	st.reasoningPartID = st.assistantMsgID + ":reasoning"
	st.textSeen = false
	st.reasoningSeen = false
	st.busy = true
	b.writes.Turn(st.id, true)
	if b.cfg.PinProvider != "" {
		b.turns.started(st.id, b.cfg.Logf)
	}
	st.status = backend.StatusBusy
	userMsg := backend.Message{ID: userMsgID, Role: "user", CreatedAt: time.Now(), ClientMessageID: prompt.ClientMessageID}
	// A command run marks its own message (PROTOCOL.md §6 session.command):
	// ACP never echoes the user message back in live mode, so this
	// synthesis is the only place the marker can be set.
	if prompt.Command != nil {
		userMsg.Command = prompt.Command
	}
	// A message another session wrote (session_send, a delegate's report) is
	// marked with its sender, as opencode's is.
	if prompt.SentBy != nil {
		sent := *prompt.SentBy
		userMsg.SentBy = &sent
	}
	userPart := backend.Part{ID: userPartID, MessageID: userMsgID, Role: "user", Type: backend.PartText, Text: prompt.Text}
	st.upsertMessage(userMsg)
	st.upsertPart(userPart)
	st.mu.Unlock()

	b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventMessage, Message: &userMsg})
	b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventPart, Part: &userPart})
	b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventStatus, Status: backend.StatusBusy})

	respCh, err := conn.callAsync("session/prompt", map[string]any{
		"sessionId": sessionID,
		"prompt":    promptContentBlocks(prompt, b.promptCaps()),
	})
	if err != nil {
		st.mu.Lock()
		st.busy = false
		b.writes.Turn(st.id, false)
		st.status = backend.StatusIdle
		st.mu.Unlock()
		b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventStatus, Status: backend.StatusIdle})
		return err
	}
	go b.awaitPromptResult(workspaceDir, sessionID, st, respCh)
	return nil
}

func (b *Backend) awaitPromptResult(workspaceDir, sessionID string, st *sessionState, respCh <-chan rpcMessage) {
	msg := <-respCh
	st.mu.Lock()
	deleted := st.deleted
	st.mu.Unlock()
	if cur, ok := b.reg.get(sessionID); deleted && ok && cur != st {
		return // the id is a new session's by now: the old turn's end is not its
	}
	// The turn is over: per-call snapshots of edits that never finished go.
	b.diffs.EndTurn(sessionID)
	st.mu.Lock()
	st.busy = false
	b.writes.Turn(st.id, false)
	finished := b.finishChildrenLocked(st)
	st.draining = len(st.queue) > 0
	assistantMsgID := st.assistantMsgID
	modelID := st.modelID
	st.status = backend.StatusIdle
	st.updatedAt = time.Now()
	st.usedAt, st.wroteAt, st.seenAt = st.updatedAt, st.updatedAt, st.updatedAt
	b.writes.Touch(st.id)

	if msg.Error != nil {
		// The reason stays with the turn's answer: an event alone is gone at the idle
		// that follows. A cancel is no error, and a lost process is shown as before.
		var failed *backend.Message
		var reason string
		status := providerStatus(msg.Error.Message)
		if !msg.Error.lost && msg.Error.Code != errRequestCancelled {
			reason = b.turnHint(modelID, msg.Error.Message)
			failed = st.failTurnLocked(assistantMsgID, reason)
			if status != "" {
				failed.ErrorVerbatim = false
				st.upsertMessage(*failed)
			}
		}
		st.mu.Unlock()
		b.emitSessions(workspaceDir, finished...)
		// -32800 is "request cancelled" (cancellation.md): an agent may answer a
		// cancelled prompt with it instead of stopReason "cancelled". Either way
		// a cancel is a quiet end of turn, never an error.
		switch {
		case msg.Error.lost:
			b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventError,
				ErrorMessage: backend.ProcessRestartedMessage, ErrorCode: backend.ProcessRestartedCode})
		case failed != nil:
			b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventMessage, Message: failed})
			code := fmt.Sprint(msg.Error.Code)
			if status != "" {
				code = status
			}
			b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventError, ErrorMessage: reason, ErrorCode: code})
		}
		b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventStatus, Status: backend.StatusIdle})
		b.drainQueue(workspaceDir, st)
		return
	}

	var res struct {
		StopReason string         `json:"stopReason"`
		Usage      map[string]any `json:"usage"`
		Meta       map[string]any `json:"_meta"`
	}
	_ = json.Unmarshal(msg.Result, &res)
	if b.cfg.PinProvider != "" && res.StopReason == "end_turn" {
		b.turns.ended(sessionID, b.cfg.Logf)
	}

	now := time.Now()
	errMsg := stopReasonError(res.StopReason)
	var failed *backend.Message
	if errMsg != "" {
		failed = st.failTurnLocked(assistantMsgID, errMsg)
	} else if idx, ok := st.msgIndex[assistantMsgID]; ok {
		st.messages[idx].Message.CompletedAt = &now
		st.messages[idx].Message.Error = ""
		st.messages[idx].Message.ErrorVerbatim = false
	}
	st.mu.Unlock()
	b.emitSessions(workspaceDir, finished...)

	// Per-turn token counts: the end-turn usage field is still a draft RFD
	// (not in the v1 schema), read when an agent sends it, also under _meta.
	turn := res.Usage
	if turn == nil {
		turn = getMap(res.Meta, "usage")
	}
	if turn != nil {
		b.applyTurnUsage(workspaceDir, st, turn)
	}
	if failed != nil {
		b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventMessage, Message: failed})
		b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventError, ErrorMessage: errMsg})
	}
	// cancelled and end_turn all just mean "the turn is over" (PROTOCOL.md/the
	// task: "cancelled → idle, no error"); refusal, max_tokens and
	// max_turn_requests carry a visible error (stopReasonError), as does a
	// JSON-RPC error (above).
	b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventStatus, Status: backend.StatusIdle})
	b.drainQueue(workspaceDir, st)
}

// providerStatusRe is how Vibe words a request its provider answered with an HTTP error.
var providerStatusRe = regexp.MustCompile(`^(?:Client|Server) error '([45]\d\d) `)

// providerStatus is the HTTP status of such a message, "" for any other failure.
func providerStatus(message string) string {
	if m := providerStatusRe.FindStringSubmatch(message); m != nil {
		return m[1]
	}
	return ""
}

// failTurnLocked ends the turn's assistant message with reason, making the message
// if the turn produced none (s.mu held).
func (s *sessionState) failTurnLocked(id, reason string) *backend.Message {
	now := time.Now()
	msg := backend.Message{ID: id, Role: "assistant", CreatedAt: now}
	if idx, ok := s.msgIndex[id]; ok {
		msg = s.messages[idx].Message
	}
	msg.CompletedAt, msg.Error, msg.ErrorVerbatim = &now, reason, true
	s.upsertMessage(msg)
	return &msg
}

// errRequestCancelled is ACP's -32800 (error.md).
const errRequestCancelled = -32800

// stopReasonError is the visible error a stop reason other than a normal end
// or a cancel carries (prompt-turn.md "Stop reasons").
func stopReasonError(reason string) string {
	switch reason {
	case "refusal":
		return "the agent refused this prompt"
	case "max_tokens":
		return "the agent stopped: the model's output token limit was reached"
	case "max_turn_requests":
		return "the agent stopped: the maximum number of model requests in one turn was reached"
	}
	return ""
}

// Cancel sends session/cancel (a notification, not a request — verified
// live) and, per the ACP spec, resolves any permission request still
// pending for this session with a "cancelled" outcome rather than leaving
// the agent's request_permission call hanging forever.
func (b *Backend) Cancel(ctx context.Context, workspaceDir, sessionID string) error {
	conn, err := b.currentConn()
	if err != nil {
		return err
	}
	st, ok := b.reg.get(sessionID)
	if ok {
		st.mu.Lock()
		pending := st.pending
		st.pending = map[string]pendingPermission{}
		st.mu.Unlock()
		for _, p := range pending {
			_ = conn.respond(p.jsonrpcID, map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}, nil)
		}
	}
	// galopin's own asks are answered here, not by the agent
	b.dismissAsks(workspaceDir, sessionID)
	// a question held for the person goes with the turn it was asked in
	b.dismissQuestions(workspaceDir, sessionID)
	// and so do the follow-ups waiting for that turn: Stop means stop
	if ok {
		b.clearQueue(workspaceDir, st)
	}
	return conn.notify("session/cancel", map[string]any{"sessionId": sessionID})
}

// openIfClosed opens a session the agent does not hold (only listed since galopin started, or the
// agent restarted) before a call about it, as a prompt does: Vibe answers "Session not found" for
// one it has not opened.
func (b *Backend) openIfClosed(ctx context.Context, workspaceDir string, st *sessionState) error {
	st.mu.Lock()
	closed := !st.active && !st.busy && st.parentID == ""
	st.usedAt = time.Now() // it is about to be set
	st.mu.Unlock()
	if !closed {
		return nil
	}
	return b.openSession(ctx, workspaceDir, st, false)
}

func (b *Backend) SetMode(ctx context.Context, workspaceDir, sessionID, modeID string) (backend.Session, error) {
	if b.modeHidden(modeID) {
		return backend.Session{}, fmt.Errorf("acp: mode %q is not offered: it would skip the permission asks", modeID)
	}
	conn, err := b.currentConn()
	if err != nil {
		return backend.Session{}, err
	}
	st, ok := b.reg.get(sessionID)
	if !ok {
		return backend.Session{}, unknownSession(sessionID)
	}
	if err := b.openIfClosed(ctx, workspaceDir, st); err != nil {
		return backend.Session{}, err
	}
	st.mu.Lock()
	st.planApproved = false
	configID := st.modeConfigID
	st.mu.Unlock()
	callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
	defer cancel()
	// Config options are the preferred form (session-config-options.md: modes
	// "will be removed in a future version"); session/set_mode is used when the
	// agent offers the mode only the old way, or does not know the option method.
	done := false
	if configID != "" {
		raw, err := conn.call(callCtx, "session/set_config_option", map[string]any{"sessionId": sessionID, "configId": configID, "value": modeID})
		if err == nil {
			done = true
			b.applyConfigResult(workspaceDir, st, raw)
		} else if !isMethodNotFound(err) {
			return backend.Session{}, b.hintErr(fmt.Errorf("acp: session/set_config_option: %w", err))
		}
	}
	if !done {
		if _, err := conn.call(callCtx, "session/set_mode", map[string]any{"sessionId": sessionID, "modeId": modeID}); err != nil {
			return backend.Session{}, fmt.Errorf("acp: session/set_mode: %w", err)
		}
	}
	st.mu.Lock()
	st.modeID = modeID
	st.modeGen++
	st.updatedAt = time.Now()
	sess := b.toSession(st)
	st.mu.Unlock()
	return sess, nil
}

func isMethodNotFound(err error) bool {
	var re *rpcError
	return errors.As(err, &re) && re.Code == -32601
}

// SetModel sets the model through the model config option when the agent
// advertised one, else through the still-unstable session/set_model. An agent
// that has neither answers a plain JSON-RPC "method not found", which this
// wraps into a message that says so rather than a bare rpc error.
func (b *Backend) SetModel(ctx context.Context, workspaceDir, sessionID, modelID string) (backend.Session, error) {
	if b.cfg.ListedOnly && !b.listedModel(modelID) {
		return backend.Session{}, errNoModel
	}
	conn, err := b.currentConn()
	if err != nil {
		return backend.Session{}, err
	}
	st, ok := b.reg.get(sessionID)
	if !ok {
		return backend.Session{}, unknownSession(sessionID)
	}
	if err := b.openIfClosed(ctx, workspaceDir, st); err != nil {
		return backend.Session{}, err
	}
	st.mu.Lock()
	configID, prev := st.modelConfigID, st.modelID
	st.mu.Unlock()
	callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
	defer cancel()
	done := false
	if configID != "" {
		set := map[string]any{"sessionId": sessionID, "configId": configID, "value": modelID}
		raw, err := conn.call(callCtx, "session/set_config_option", set)
		if err != nil && b.cfg.ListedOnly {
			if err = b.reopen(ctx, workspaceDir, st); err == nil {
				raw, err = conn.call(callCtx, "session/set_config_option", set)
			}
			if err != nil {
				// a refused value can move the agent to another model
				st.mu.Lock()
				st.agentModel = ""
				st.mu.Unlock()
			}
		}
		if err != nil && !isMethodNotFound(err) {
			if release := b.reloadForModel(callCtx, workspaceDir, st, modelID); release != nil {
				raw, err = conn.call(callCtx, "session/set_config_option", set)
				// after the rest of this change, so that a prompt queued meanwhile runs on it
				defer release()
			}
		}
		if err == nil {
			done = true
			b.applyConfigResult(workspaceDir, st, raw)
		} else if !isMethodNotFound(err) {
			return backend.Session{}, fmt.Errorf("acp: session/set_config_option: %w", err)
		}
	}
	if !done {
		if _, err := conn.call(callCtx, "session/set_model", map[string]any{"sessionId": sessionID, "modelId": modelID}); err != nil {
			// goose and pi-acp advertise the model as a config option and answer
			// "method not found" to the unstable session/set_model: the stable
			// way is session/set_config_option on that option.
			if !isMethodNotFound(err) {
				return backend.Session{}, b.hintErr(fmt.Errorf("acp: session/set_model failed: %w", err))
			}
			if _, err2 := conn.call(callCtx, "session/set_config_option", map[string]any{"sessionId": sessionID, "configId": "model", "value": modelID}); err2 != nil {
				return backend.Session{}, fmt.Errorf("acp: neither session/set_model nor session/set_config_option is supported by this agent: %w", err2)
			}
		}
	}
	st.mu.Lock()
	st.modelID, st.agentModel, st.modelHeld = modelID, modelID, false
	st.updatedAt = time.Now()
	st.mu.Unlock()
	b.keepModel(sessionID, modelID)
	if modelID != prev {
		b.dropEffort(st)
	}
	// the agent puts the new model on that model's own thinking level: the person's choice
	// (or the default) goes back on
	b.syncEffort(ctx, workspaceDir, st)
	st.mu.Lock()
	sess := b.toSession(st)
	st.mu.Unlock()
	return sess, nil
}

// reloadForModel makes a session that was open before modelID was listed read the agent's
// config again, out of the user's sight. It returns nil when there is nothing to gain or a turn
// runs, else what gives the session back: prompts wait until then.
func (b *Backend) reloadForModel(ctx context.Context, workspaceDir string, st *sessionState, modelID string) (release func()) {
	if b.cfg.ReloadCommand == "" || b.cfg.Models == nil ||
		!slices.ContainsFunc(b.cfg.Models(), func(m backend.Model) bool { return m.ID == modelID }) {
		return nil
	}
	conn, err := b.currentConn()
	if err != nil {
		return nil
	}
	st.mu.Lock()
	if !st.active || st.reserveLocked() != nil {
		st.mu.Unlock()
		return nil
	}
	st.naming = new([]replayedUser) // keeps the command's answer out of the transcript
	st.mu.Unlock()
	_, err = conn.call(ctx, "session/prompt", map[string]any{"sessionId": st.id,
		"prompt": []any{map[string]any{"type": "text", "text": b.cfg.ReloadCommand}}})
	if err != nil {
		b.cfg.Logf("acp: reloading the agent's config: %v", err)
	}
	st.mu.Lock()
	st.naming = nil
	st.mu.Unlock()
	return func() { b.release(workspaceDir, st) }
}

// applyConfigResult folds a session/set_config_option answer (the complete
// option list) into the session's selectors.
func (b *Backend) applyConfigResult(workspaceDir string, st *sessionState, raw json.RawMessage) {
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return
	}
	b.applyConfig(workspaceDir, st, parseSessionConfig(m, b.cfg.ModelProvider))
}

// applyConfig records a session's selectors from a configOptions list (an
// answer or a config_option_update). Only selectors the list names change.
func (b *Backend) applyConfig(workspaceDir string, st *sessionState, cfg sessionConfig) {
	st.mu.Lock()
	if cfg.providerID != "" {
		st.agentProvider = cfg.providerID
	}
	if cfg.modelConfigID != "" {
		st.agentModel = cfg.modelID
	}
	st.mu.Unlock()
	if cfg.effortConfigID != "" {
		st.mu.Lock()
		st.effortConfigID, st.effortNow, st.effortValues = cfg.effortConfigID, cfg.effortID, cfg.effortValues
		st.mu.Unlock()
	}
	if cfg.modeConfigID == "" && cfg.modelConfigID == "" {
		return
	}
	caps := b.reg.ownCaps(workspaceDir)
	st.mu.Lock()
	if cfg.modeConfigID != "" {
		st.modeConfigID = cfg.modeConfigID
		if !b.modeHidden(cfg.modeID) {
			st.modeID = cfg.modeID
		}
		caps.modes = b.visibleModes(cfg.modes)
	}
	if cfg.modelConfigID != "" {
		st.modelConfigID = cfg.modelConfigID
		if !st.modelHeld {
			st.modelID = cfg.modelID
			b.keepModel(st.id, cfg.modelID)
		}
		if b.cfg.PinProvider == "" || cfg.providerID == "" || cfg.providerID == b.cfg.PinProvider {
			caps.models = cfg.models // another provider's are not offered
		}
	}
	st.mu.Unlock()
	b.reg.setCaps(workspaceDir, caps)
}

// ReplyPermission answers a pending session/request_permission with the
// optionId matching decision's kind (PROTOCOL.md/the task:
// once->allow_once, always->allow_always (falling back to allow_once if
// the agent offered none), reject->reject_once (falling back to
// reject_always)).
func (b *Backend) ReplyPermission(ctx context.Context, workspaceDir, sessionID, requestID string, decision backend.Decision, message string) error {
	// galopin's own approvals are held here and never reach the agent.
	if isGalopinAsk(requestID) {
		return b.replyGalopinAsk(workspaceDir, sessionID, requestID, decision, message)
	}
	conn, err := b.currentConn()
	if err != nil {
		return err
	}
	st, ok := b.reg.get(sessionID)
	if !ok {
		return unknownSession(sessionID)
	}
	if err := b.waitReasserted(ctx, st, decision); err != nil {
		return err
	}
	st.mu.Lock()
	pending, ok := st.pending[requestID]
	if ok {
		delete(st.pending, requestID)
	}
	st.mu.Unlock()
	if !ok {
		return fmt.Errorf("acp: no pending permission %q", requestID)
	}
	if pending.planExit && decision != backend.DecisionReject {
		// before the answer: the agent reports the mode it left for at once
		st.mu.Lock()
		st.planApproved = true
		st.mu.Unlock()
	}
	var optionID string
	switch decision {
	case backend.DecisionOnce:
		// Only allow_once is "once": offering the agent's allow_always for it
		// would widen what the user approved.
		optionID = findOptionByKind(pending.options, "allow_once")
	case backend.DecisionAlways:
		optionID = findOptionByKind(pending.options, "allow_always", "allow_once")
		// goose keeps an "always" for good, and a delegation must go on asking:
		// what it names is checked here.
		if b.cfg.PinProvider != "" && isDelegation(pending.request.Title) {
			optionID = findOptionByKind(pending.options, "allow_once")
		}
	case backend.DecisionReject:
		optionID = findOptionByKind(pending.options, "reject_once", "reject_always")
	}
	if b.cfg.OnceOnly && decision == backend.DecisionAlways {
		optionID = findOptionByKind(pending.options, "allow_once")
	}
	if optionID == "" {
		return fmt.Errorf("acp: no permission option matches decision %q (options: %+v)", decision, pending.options)
	}
	if err := conn.respond(pending.jsonrpcID, map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": optionID}}, nil); err != nil {
		return err
	}
	b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventPermissionReplied, RequestID: requestID, Decision: decision, By: "user"})
	return nil
}

func (b *Backend) Modes(ctx context.Context, workspaceDir string) ([]backend.Mode, error) {
	return b.reg.getCaps(workspaceDir).modes, nil
}

func (b *Backend) Models(ctx context.Context, workspaceDir string) ([]backend.Model, error) {
	// Cerea offers an image attachment only for a model that claims images; an
	// ACP agent has one prompt capability for all its models.
	images := b.promptCaps().promptImage
	if workspaceDir == "" {
		workspaceDir = b.cfg.Dir // no folder named: not the list of whichever was used last
	}
	models := append([]backend.Model(nil), b.reg.getCaps(workspaceDir).models...)
	if (len(models) == 0 || b.cfg.ModelsCurrent) && b.cfg.Models != nil {
		// No session has reported models yet (the composer asks before one exists), or the
		// config is newer than what one reported: the
		// engine's own list, when it has one (Vibe: the models galopin wrote for it),
		// stamped per model (only galopin-proxy entries are gateway models).
		models = append([]backend.Model(nil), b.cfg.Models()...)
		if b.cfg.ModelProvider != nil {
			for i := range models {
				models[i].ProviderID = b.cfg.ModelProvider(models[i].ID)
			}
		}
	}
	var efforts map[string][]string
	if b.cfg.Efforts && b.cfg.ModelEfforts != nil {
		efforts = b.cfg.ModelEfforts()
	}
	for i := range models {
		// one of the user's own models says for itself (ModelProvider: "" is not the gateway's)
		models[i].Images = images && (!b.cfg.ModelsCurrent || models[i].ProviderID != "" || models[i].Images)
		if e := efforts[models[i].ID]; len(e) > 0 {
			models[i].Efforts, models[i].Reasoning = append([]string(nil), e...), true
		}
	}
	return models, nil
}

// RefreshModels implements backend.ModelRefresher. Without a list galopin wrote,
// only a session says which models the agent has in a folder (a project can have
// its own): one is opened for it, when the user asked, and deleted at once. The
// other folders with a known list are read after it; one that fails keeps its list.
func (b *Backend) RefreshModels(ctx context.Context, workspaceDir string, asked bool) error {
	if b.cfg.Models != nil || !asked {
		return nil
	}
	if workspaceDir == "" {
		workspaceDir = b.cfg.Dir
	}
	others := b.reg.capsDirs()
	if err := b.readModels(ctx, workspaceDir); err != nil {
		return err
	}
	for _, dir := range others {
		if dir == workspaceDir {
			continue
		}
		if err := b.readModels(ctx, dir); err != nil {
			b.cfg.Logf("acp: the models of one folder were not read again: %v", err)
		}
	}
	// A folder without a list of its own goes by the one asked about, not by the last one read.
	b.reg.setLastCaps(workspaceDir)
	return nil
}

func (b *Backend) readModels(ctx context.Context, dir string) error {
	s, err := b.CreateSession(ctx, dir, backend.CreateSessionOptions{})
	if err != nil {
		return err
	}
	// The time for reading may be used up by now: the session goes all the same.
	dctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if err := b.DeleteSession(dctx, dir, s.ID); err != nil {
		b.cfg.Logf("acp: the session opened to read the models was not deleted: %v", err)
	}
	return nil
}

var _ backend.ModelRefresher = (*Backend)(nil)

// Transcript returns the session's accumulated state if this process has
// it (live prompts, created here, or an earlier replay), otherwise opens the
// session with its history: session/load where the agent advertised
// loadSession, else session/resume (which replays nothing, so the history is
// empty but the session is usable). The agent replays the history as
// session/update notifications, which fill the registry through the same
// handleNotify path a live turn uses (events.go); the notifications are lines
// the connection's reader sees before the load response, so by the time the
// call returns the registry holds all of it (PROTOCOL.md §7's no-gap guarantee).
func (b *Backend) Transcript(ctx context.Context, workspaceDir, sessionID string) (backend.Transcript, error) {
	if b.reg.isGone(sessionID) { // deleted: reading it must not bring it back
		return backend.Transcript{}, unknownSession(sessionID)
	}
	st, ok := b.reg.get(sessionID)
	if ok {
		b.forgetIfChanged(ctx, workspaceDir, st)
		st.mu.Lock()
		st.usedAt = time.Now()
		// While a load runs only part of the history is here: wait for it in openSession.
		ok = st.loaded || st.busy || (len(st.messages) > 0 && !st.lateReplay && !st.replaying)
		st.mu.Unlock()
	}
	if !ok {
		if st, ok = b.reg.getOrCreateListed(sessionID, workspaceDir); !ok {
			return backend.Transcript{}, unknownSession(sessionID)
		}
		if err := b.openSession(ctx, workspaceDir, st, true); err != nil {
			return backend.Transcript{}, err
		}
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	st.reread = false
	return st.toTranscript(), nil
}

// openSession makes the agent hold a session this process did not create (one
// session/list found, or one the agent forgot when it restarted). withHistory
// asks for the transcript: session/load is then preferred, because only it
// replays the conversation. So it is when galopin holds no whole transcript of the
// session (none, or part of a replay that was given up): a resume would leave it opened with its older messages missing, from the
// view and from what a rollback pairs its messages with (rewind.go). With the
// transcript held session/resume is preferred (no replay to rebuild or duplicate)
// and session/load is the fallback. An agent with
// neither is left alone, as before. One open at a time: a second caller finds
// the first one's result.
//
// A load is not cancelled with its caller (a dropped link, say): the agent would go on
// replaying, and what still arrived would be taken for new messages. It finishes, the next
// caller finds the session open, and this one gets its context's error, so nothing is
// sent for a caller that is gone.
func (b *Backend) openSession(ctx context.Context, workspaceDir string, st *sessionState, withHistory bool) error {
	b.forgetIfChanged(ctx, workspaceDir, st)
	now, opened, err := b.openSessionLocked(ctx, workspaceDir, st, withHistory)
	// Another process holds the session (Vibe keeps a lock per open one). Just
	// after ours started it is most likely the one before, still shutting down:
	// waited for, without keeping other sessions from opening. Any other holder
	// is not going away, and is said at once.
	for attempt := 0; attempt < len(openBusyDelays); attempt++ {
		var held *backend.OpenElsewhereError
		if conn, cerr := b.currentConn(); !errors.As(err, &held) || cerr != nil || time.Since(conn.since) >= openBusyWindow {
			break
		}
		b.cfg.Logf("acp: session %s is open in another process, retrying in %s", st.id, openBusyDelays[attempt])
		select {
		case <-time.After(openBusyDelays[attempt]):
		case <-ctx.Done():
			return ctx.Err()
		}
		now, opened, err = b.openSessionLocked(ctx, workspaceDir, st, withHistory)
	}
	if err != nil || !opened {
		return err
	}
	// Outside the lock: setting them is a call of its own. The provider first: a
	// model is chosen among its own. Reading a session is not refused, a turn is.
	if err := b.pinProvider(ctx, workspaceDir, st); err != nil {
		b.cfg.Logf("acp: session %s: %v", st.id, err)
	}
	st.mu.Lock()
	st.openedOn = now
	st.mu.Unlock()
	// A turn checks again and is refused; reading is not.
	if err := b.restoreChoices(ctx, workspaceDir, st); err != nil {
		b.cfg.Logf("acp: session %s: %v", st.id, err)
	}
	return ctx.Err()
}

// openSessionLocked opens the session; opened is false when there was nothing to do.
func (b *Backend) openSessionLocked(ctx context.Context, workspaceDir string, st *sessionState, withHistory bool) (cfg sessionConfig, opened bool, err error) {
	b.loadMu.Lock()
	defer b.loadMu.Unlock()
	st.mu.Lock()
	done := st.active || (withHistory && st.loaded)
	withHistory = withHistory || !st.loaded
	st.mu.Unlock()
	if done {
		return cfg, false, nil
	}
	if err := ctx.Err(); err != nil { // gone while it waited: do not start a load for it
		return cfg, false, err
	}
	b.infoMu.Lock()
	canLoad, canResume := b.agentCaps.loadSession, b.agentCaps.sessionResume
	b.infoMu.Unlock()
	// sessionCapabilities.resume gates session/resume; loadSession gates
	// session/load. They are independent (goose advertises loadSession alone).
	method := ""
	switch {
	case withHistory && canLoad, !withHistory && !canResume && canLoad:
		method = "session/load"
	case canResume:
		method = "session/resume"
	}
	if method == "" {
		st.mu.Lock()
		st.loaded = true
		st.mu.Unlock()
		return cfg, false, nil
	}
	conn, err := b.currentConn()
	if err != nil {
		return cfg, false, err
	}
	if err := b.prepareLoad(context.WithoutCancel(ctx), workspaceDir, st, conn); err != nil {
		return cfg, false, err
	}
	if err := ctx.Err(); err != nil {
		return cfg, false, err
	}
	caller, timeout := ctx, rpcCallTimeout
	if method == "session/load" {
		ctx, timeout = context.WithoutCancel(ctx), loadTimeout
	}
	sessionID := st.id
	var (
		raw json.RawMessage
		ep  backend.MCPEndpoint
	)
	asked := time.Now()
	kept := b.reg.models.get(sessionID)
	st.mu.Lock()
	if kept != "" {
		st.modelID, st.modelHeld = kept, true
	}
	if method == "session/load" {
		// The replay rebuilds the transcript, so what is held is dropped first
		// (a re-open after an agent restart would otherwise double it).
		st.messages, st.todos = nil, nil
		st.msgIndex, st.partIndex, st.partOwner = map[string]int{}, map[string]int{}, map[string]int{}
		st.replaying, st.replayRole, st.replaySeq, st.replayMsgID = true, "", 0, ""
	}
	var heldMCP backend.MCPEndpoint
	if st.agentHolds {
		heldMCP = st.mcp
	}
	st.mu.Unlock()
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	var servers []any
	if heldMCP != nil && b.MCPCapable() {
		// ep stays nil: the endpoint is already bound, and no failure here may revoke it
		servers = mcpEntry(heldMCP)
	} else {
		servers, ep = b.mcpServers()
	}
	params := map[string]any{"sessionId": sessionID, "cwd": workspaceDir, "mcpServers": servers}
	if meta := b.sessionMeta(workspaceDir); len(meta) > 0 {
		params["_meta"] = meta
	}
	raw, err = b.callOpen(callCtx, conn, method, workspaceDir, params)
	cancel()
	st.mu.Lock()
	st.replaying = false
	if err != nil && method == "session/load" {
		// Part of a history is not shown as the history: the next read loads it again.
		st.messages, st.todos = nil, nil
		st.msgIndex, st.partIndex, st.partOwner = map[string]int{}, map[string]int{}, map[string]int{}
		if errors.Is(err, context.DeadlineExceeded) {
			st.lateReplay = true
		}
	}
	st.mu.Unlock()
	if err != nil {
		switch {
		case ep == nil:
		case method == "session/load" && errors.Is(err, context.DeadlineExceeded):
			// The agent may finish the load and keep the session with this endpoint,
			// ignoring the servers of the next: keep it, and offer it again.
			b.adoptMCP(st, ep)
			st.mu.Lock()
			st.agentHolds = true
			st.mu.Unlock()
		default:
			ep.Revoke()
		}
		if isOpenElsewhere(err) {
			return cfg, false, &backend.OpenElsewhereError{Agent: b.cfg.Name}
		}
		return cfg, false, b.hintErr(fmt.Errorf("acp: %s: %w", method, err))
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) == nil {
		cfg = parseSessionConfig(m, b.cfg.ModelProvider)
		curMode := b.assertMode(ctx, sessionID, cfg.modeID)
		caps := workspaceCaps{modes: b.visibleModes(cfg.modes), models: cfg.models}
		if b.cfg.PinProvider != "" && cfg.providerID != b.cfg.PinProvider {
			caps.models = b.reg.ownCaps(workspaceDir).models
		}
		b.reg.setCaps(workspaceDir, caps)
		st.mu.Lock()
		st.agentProvider, st.agentModel, st.pinnedOn = cfg.providerID, cfg.modelID, nil
		if st.modeID == "" || b.modeHidden(st.modeID) {
			st.modeID = curMode
		}
		if st.modelID == "" {
			st.modelID = cfg.modelID
		}
		st.modeConfigID, st.modelConfigID = cfg.modeConfigID, cfg.modelConfigID
		st.effortConfigID, st.effortNow, st.effortValues = cfg.effortConfigID, cfg.effortID, cfg.effortValues
		st.mu.Unlock()
	}
	st.mu.Lock()
	st.loaded = true
	st.active, st.agentHolds = true, false
	st.replayed = method == "session/load"
	if st.replayed {
		st.seenAt = asked // what was written while it loaded is read next time
	}
	st.usedAt = time.Now()
	st.mu.Unlock()
	b.adoptMCP(st, ep)
	b.syncEffort(ctx, workspaceDir, st)
	if method == "session/load" {
		b.trimReplays(sessionID)
	}
	return cfg, true, caller.Err()
}

// openBusyWindow is how long after the agent's process started the one before it
// may still hold a session.
var openBusyWindow = 30 * time.Second

// openBusyDelays are the waits between retries of a session/load or session/resume
// that fails because another process holds the session (a variable for the tests).
var openBusyDelays = []time.Duration{500 * time.Millisecond, time.Second, 2 * time.Second, 2 * time.Second, 2 * time.Second}

// hintErr is hint for an error returned to the caller: when the engine has a better
// message for it, that message replaces the error's text.
func (b *Backend) hintErr(err error) error {
	if err == nil || b.cfg.ErrorHint == nil {
		return err
	}
	if h := b.cfg.ErrorHint(err.Error()); h != "" {
		return errors.New(h)
	}
	return err
}

// hint applies the engine's ErrorHint to an agent's error message.
func (b *Backend) hint(message string) string {
	if b.cfg.ErrorHint != nil {
		if h := b.cfg.ErrorHint(message); h != "" {
			return h
		}
	}
	return message
}

// turnHint is hint for a failed turn, which may also go by the model.
func (b *Backend) turnHint(modelID, message string) string {
	if h := b.hint(message); h != message || b.cfg.ModelErrorHint == nil {
		return h
	}
	if h := b.cfg.ModelErrorHint(modelID, message); h != "" {
		return h
	}
	return message
}

func (b *Backend) promptCaps() acpAgentCapabilities {
	b.infoMu.Lock()
	defer b.infoMu.Unlock()
	return b.agentCaps
}

// callOpen is a session/new, session/load or session/resume call, with the engine's
// BeforeSession work done first and no other open overlapping it.
func (b *Backend) callOpen(ctx context.Context, conn *rpcConn, method, workspaceDir string, params map[string]any) (raw json.RawMessage, err error) {
	b.shadow(params)
	defer func() {
		if err == nil {
			b.dropExtensions(ctx, conn, raw, params)
		}
	}()
	if b.cfg.BeforeSession == nil {
		return conn.call(ctx, method, params)
	}
	b.openMu.Lock()
	defer b.openMu.Unlock()
	if err := ctx.Err(); err != nil { // timed out while it waited: a session made now would be nobody's
		return nil, err
	}
	b.cfg.BeforeSession(workspaceDir)
	if b.cfg.AfterSession != nil {
		defer b.cfg.AfterSession()
	}
	return conn.call(ctx, method, params)
}
