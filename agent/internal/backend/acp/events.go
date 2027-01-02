package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"galopin/internal/backend"
)

// Subscribe returns the channel every normalized event this backend
// produces is pushed onto, for as long as ctx lives. Unlike
// internal/backend/opencode (one long-lived SSE stream to reconnect), ACP
// events arrive as session/update notifications on whichever connection is
// currently up; handleNotify (called from the active rpcConn's read loop,
// see acp.go's serveConn) pushes onto this same channel across restarts, so
// from Subscribe's caller's point of view there is exactly one continuous
// stream regardless of how many times the child process has been
// respawned.
// Subscribe never closes the returned channel on its own — a restarted
// child process is not a new epoch (the supervise loop's reconnect+
// re-handshake is meant to be transparent, matching
// internal/backend/opencode's SSE reconnect), so only the whole agent
// process exiting ends the subscription, and nothing needs to observe that
// over this channel (the caller's own ctx ends first).
func (b *Backend) Subscribe(ctx context.Context) (<-chan backend.BackendEvent, error) {
	b.eventsMu.Lock()
	if b.events == nil {
		b.events = make(chan backend.BackendEvent, 256)
	}
	ch := b.events
	b.eventsMu.Unlock()
	return ch, nil
}

func (b *Backend) emit(workspaceDir, sessionID string, ev backend.Event) {
	b.eventsMu.Lock()
	if b.events == nil {
		b.events = make(chan backend.BackendEvent, 256)
	}
	ch := b.events
	b.eventsMu.Unlock()
	ch <- backend.BackendEvent{WorkspaceDir: workspaceDir, SessionID: sessionID, Event: ev}
}

// handleRequest answers an incoming JSON-RPC request from the agent.
// session/request_permission is the only one this client implements; every
// other agent->client request (fs/*, terminal/*) is refused outright — we
// advertised neither capability in initialize; see conn.go's refuse.
func (b *Backend) handleRequest(id json.RawMessage, method string, params json.RawMessage) {
	if method != "session/request_permission" {
		if conn, err := b.currentConn(); err == nil {
			_ = conn.refuse(id, method)
		}
		return
	}
	var p struct {
		SessionID string             `json:"sessionId"`
		ToolCall  map[string]any     `json:"toolCall"`
		Options   []permissionOption `json:"options"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	st, ok := b.reg.get(p.SessionID)
	if !ok {
		st = b.reg.getOrCreate(p.SessionID, "")
	}

	// An ask may omit what the call's own tool_call said (Vibe sends no kind
	// and no title): complete it before it is classified.
	p.ToolCall = b.enrichAsk(st, p.ToolCall)

	if b.internalAsk(p.ToolCall) {
		if conn, err := b.currentConn(); err == nil {
			_ = conn.respond(id, map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": findOptionByKind(p.Options, "allow_once")}}, nil)
		}
		return
	}
	st.mu.Lock()
	dir := st.workspaceDir
	st.mu.Unlock()
	p.ToolCall = locateSearch(dir, p.ToolCall)

	why := b.delegationRefusal(st, p.ToolCall)
	if why == "" {
		why = b.unattendedRefusal(st, p.ToolCall)
	}
	if why != "" {
		b.cfg.Logf("acp: session %s: %s", p.SessionID, why)
		st.refuse(getStr(p.ToolCall, "toolCallId"), why)
		if conn, err := b.currentConn(); err == nil {
			_ = conn.respond(id, map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": findOptionByKind(p.Options, "reject_once", "reject_always")}}, nil)
		}
		return
	}

	localID := fmt.Sprintf("%s:perm:%s", p.SessionID, getStr(p.ToolCall, "toolCallId"))
	meta := askMetadata(p.ToolCall)
	req := backend.PermissionRequest{
		ID:        localID,
		SessionID: p.SessionID,
		Tool:      askToolName(p.ToolCall, meta),
		Title:     getStr(p.ToolCall, "title"),
		CallID:    getStr(p.ToolCall, "toolCallId"),
		Metadata:  meta,
	}

	if b.isOwnAskUser(st, p.ToolCall) {
		req.Metadata["galopinTool"] = "ask_user"
	}

	st.mu.Lock()
	if isDelegation(req.Title) {
		if st.letThrough == nil {
			st.letThrough = map[string]bool{}
		}
		st.letThrough[req.CallID] = true
		delete(st.refused, req.CallID) // an id can come again
	}
	st.pending[localID] = pendingPermission{jsonrpcID: id, options: p.Options, request: req,
		planExit: b.cfg.HoldPlan && askedTool(p.ToolCall) == "ExitPlanMode"}
	workspaceDir := st.workspaceDir
	st.mu.Unlock()

	// The ask comes before the tool runs: snapshot the files it names now.
	b.trackEdit(st.id, workspaceDir, p.ToolCall)

	b.emit(workspaceDir, p.SessionID, backend.Event{Kind: backend.EventPermissionAsked, Request: &req})
}

// handleNotify processes every agent->client notification: session/update
// is the only one ACP defines that this backend needs (PROTOCOL.md §7's
// normalized events are all derived from it).
func (b *Backend) handleNotify(method string, params json.RawMessage) {
	if method != "session/update" {
		return
	}
	var p struct {
		SessionID string          `json:"sessionId"`
		Update    json.RawMessage `json:"update"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	var upd map[string]any
	if err := json.Unmarshal(p.Update, &upd); err != nil {
		return
	}
	kind := getStr(upd, "sessionUpdate")

	if _, ok := b.muted.Load(p.SessionID); ok {
		return
	}
	st, ok := b.reg.get(p.SessionID)
	if !ok {
		st = b.reg.getOrCreate(p.SessionID, "")
	}

	st.mu.Lock()
	if st.naming != nil { // a replay asked for its message ids only (rewind.go learnEntryIDs)
		if kind == "user_message_chunk" {
			*st.naming = addReplayedUser(*st.naming, upd)
		}
		st.mu.Unlock()
		return
	}
	st.mu.Unlock()

	switch kind {
	case "agent_message_chunk":
		b.handleTextChunk(st, "assistant", upd, false)
	case "agent_thought_chunk":
		b.handleTextChunk(st, "assistant", upd, true)
	case "user_message_chunk":
		b.handleTextChunk(st, "user", upd, false)
	case "tool_call":
		b.handleToolCall(st, upd)
	case "tool_call_update":
		b.handleToolCall(st, upd)
	case "plan":
		b.handlePlan(st, upd)
	case "current_mode_update":
		b.handleModeUpdate(st, upd)
	case "available_commands_update":
		b.handleAvailableCommands(st, upd)
	case "session_info_update":
		b.handleSessionInfo(st, upd)
	case "usage_update":
		b.handleUsageUpdate(st, upd)
	case "config_option_update":
		st.mu.Lock()
		prev := st.modeID
		st.mu.Unlock()
		b.applyConfig(st.workspaceDir, st, parseSessionConfig(upd, b.cfg.ModelProvider))
		st.mu.Lock()
		now := st.modeID
		st.mu.Unlock()
		b.followPlan(st, prev, now)
		st.mu.Lock()
		sess := b.toSession(st)
		workspaceDir := st.workspaceDir
		st.mu.Unlock()
		b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventSession, Session: &sess})
	default:
		// Anything else (cursor_update, notice, ...) is unmapped, dropped per
		// PROTOCOL.md §5's forward-compatibility rule (unknown kinds are ignored).
	}
}

// handleAvailableCommands caches the session's command list (PROTOCOL.md §6
// backend.commands): the one ACP message that says what this session can
// run. Fields map directly — name, description, input.hint — and nothing
// more is claimed: no origin, no template, so shell stays unknown and the
// commandShell policy gates every ACP command until an owner opts in.
func (b *Backend) handleAvailableCommands(st *sessionState, upd map[string]any) {
	var commands []backend.Command
	for _, raw := range getSlice(upd, "availableCommands") {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		name := getStr(m, "name")
		if name == "" {
			continue
		}
		cmd := backend.Command{
			Name:        name,
			Description: getStr(m, "description"),
			Source:      backend.SourceCommand,
			Hints:       []string{},
		}
		if input := getMap(m, "input"); input != nil {
			if hint := getStr(input, "hint"); hint != "" {
				cmd.Hints = append(cmd.Hints, hint)
			}
		}
		commands = append(commands, cmd)
	}
	if commands == nil {
		commands = []backend.Command{}
	}
	st.mu.Lock()
	st.commands = commands
	st.mu.Unlock()
}

// handleTextChunk folds one agent_message_chunk/agent_thought_chunk
// /user_message_chunk into the session's transcript, applying the text
// contract (PROTOCOL.md §7: the first "part" event for a part id carries
// the text so far, later growth is "delta" only).
//
// Two id strategies, chosen by whether a Prompt call is in flight for this
// session (st.busy): while busy, ids are derived from our own turn counter
// so a chatty agent that mints a fresh message id per chunk still produces
// "one message per turn per role" (PROTOCOL.md/the task); otherwise (a
// session/load replay, which happens before any Prompt on this process —
// see ops.go's Transcript) there is no turn to derive from, so the chunk's
// own ACP message id is used directly.
func (b *Backend) handleTextChunk(st *sessionState, role string, upd map[string]any, reasoning bool) {
	content := getMap(upd, "content")
	text := getStr(content, "text")
	if content != nil && getStr(content, "type") != "text" && role == "user" && !reasoning {
		// An image or file chunk of the person's own prompt (an attachments-only prompt has no
		// text): the agent's id for the turn's message is still the first echo's.
		st.mu.Lock()
		if !st.replaying && st.busy && st.userMsgID != "" && !st.echoSeen && st.userText == "" {
			st.echoSeen = true
			if id := getStr(upd, "messageId", "messageID"); id != "" && !st.lateReplay {
				st.entryIDs[st.userMsgID] = id
			}
		}
		st.mu.Unlock()
		return
	}
	if content == nil || getStr(content, "type") != "text" {
		return
	}
	acpMsgID := getStr(upd, "messageId", "messageID")

	st.mu.Lock()
	replaying := st.replaying
	if role == "user" && !replaying && st.busy && st.userMsgID != "" && !reasoning && !st.echoSeen && echoMatches(text, st.userText) {
		// An agent that echoes the person's prompt while the turn runs (Vibe 3.1.3; 3.2.9 does not
		// for galopin, see rewind.go learnEntryIDs): the message is
		// already in the transcript, galopin wrote it; only the agent's own id for the first
		// echo of the turn, and only when its text is the prompt's, is kept (rewind and fork
		// name it). Any other user chunk is shown as the message it is.
		st.echoSeen = true
		if acpMsgID != "" && !st.lateReplay {
			st.entryIDs[st.userMsgID] = acpMsgID
		}
		st.mu.Unlock()
		return
	}
	if st.replaying {
		// A replayed history: an agent that sends no message ids (goose) is
		// grouped one message per run of the same role.
		if acpMsgID == "" {
			if st.replayRole != role {
				st.replaySeq++
				st.replayRole = role
			}
			acpMsgID = fmt.Sprintf("%s:replay:%d", st.id, st.replaySeq)
		} else {
			st.replayRole = role
		}
	}
	var msgID, partID string
	var firstChunk bool
	if role == "assistant" && st.busy {
		msgID = st.assistantMsgID
		if reasoning {
			partID = st.reasoningPartID
			firstChunk = !st.reasoningSeen
			st.reasoningSeen = true
		} else {
			partID = st.textPartID
			firstChunk = !st.textSeen
			st.textSeen = true
		}
	} else {
		msgID = acpMsgID
		if reasoning {
			partID = "reason:" + acpMsgID
		} else {
			partID = "part:" + acpMsgID
		}
		_, firstChunk = st.partIndex[partID]
		firstChunk = !firstChunk
		if firstChunk {
			st.upsertMessage(backend.Message{ID: msgID, Role: role, CreatedAt: time.Now()})
		}
	}
	if msgID == "" {
		st.mu.Unlock()
		return
	}
	partType := backend.PartText
	if reasoning {
		partType = backend.PartReason
	}
	var part backend.Part
	if firstChunk {
		part = backend.Part{ID: partID, MessageID: msgID, Role: role, Type: partType, Text: text}
		st.upsertPart(part)
	} else {
		st.appendDelta(partID, text)
	}
	workspaceDir := st.workspaceDir
	st.mu.Unlock()

	if replaying {
		// A replay is history, not news: the transcript is served whole by
		// Transcript/History, so no per-chunk event goes out (thousands of them
		// would flood the link and the viewer while the load is still running).
		return
	}
	if firstChunk {
		b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventPart, Part: &part})
	} else {
		b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventDelta, MessageID: msgID, PartID: partID, Role: role, Field: "text", Delta: text})
	}
}

// handleToolCall folds a tool_call or tool_call_update into the session's
// transcript as a tool Part, keyed by ACP's own (stable) toolCallId.
func (b *Backend) handleToolCall(st *sessionState, upd map[string]any) {
	callID := getStr(upd, "toolCallId")
	if callID == "" {
		return
	}
	partID := "tool:" + callID

	st.mu.Lock()
	st.rememberCall(callID, upd)
	replaying := st.replaying
	// A replayed call's commands ended with the process that ran it.
	st.usedShell = st.usedShell || !replaying && mayLeaveACommand(upd)
	msgID := ""
	if _, ok := st.partIndex[partID]; ok {
		msgID = st.messages[st.partOwner[partID]].Message.ID
	} else if replaying {
		// A run of consecutive tool calls shares one message instead of a
		// message each (a long session has thousands of calls); text before
		// or after the run is a message of its own.
		if st.replayRole != "tool" || st.replayMsgID == "" {
			st.replaySeq++
			st.replayRole = "tool"
			st.replayMsgID = fmt.Sprintf("%s:replay:%d", st.id, st.replaySeq)
			st.upsertMessage(backend.Message{ID: st.replayMsgID, Role: "assistant", CreatedAt: time.Now()})
		}
		msgID = st.replayMsgID
	} else if st.busy {
		msgID = st.assistantMsgID
	} else {
		msgID = "tool_msg:" + callID
		st.upsertMessage(backend.Message{ID: msgID, Role: "assistant", CreatedAt: time.Now()})
	}

	// An update names only what changed (tool-calls.md: every field but
	// toolCallId is optional), so it is merged onto the call as it stands: a
	// bare {toolCallId, status} must not blank the call's name, title or input.
	var prev backend.Part
	idx, hasPrev := st.partIndex[partID]
	if hasPrev {
		prev = st.messages[st.partOwner[partID]].Parts[idx]
	}
	part := prev
	if !hasPrev {
		part = backend.Part{ID: partID, MessageID: msgID, Role: "assistant", Type: backend.PartTool, CallID: callID, ToolStatus: backend.ToolPending}
	}
	// Vibe repeats the kind on every update but the title only when it changed: a
	// bare "other" says nothing, and must not replace the name the call has.
	if name := toolName(upd); name != "" && (!hasPrev || name != "other" && getStr(upd, "kind", "name") != "") {
		part.Tool = name
	}
	if part.Tool == "" {
		part.Tool = "tool" // never nameless: a call with no kind, name or title
	}
	if t := getStr(upd, "title"); t != "" {
		part.Title = t
	}
	if status := getStr(upd, "status"); status != "" {
		part.ToolStatus = mapToolStatus(status)
	}
	if in := getMap(upd, "rawInput"); in != nil {
		part.Input = in
	} else if part.Input == nil {
		part.Input = locationInput(upd)
	}
	switch part.ToolStatus {
	case backend.ToolCompleted:
		if out := toolCallText(upd); out != "" {
			part.Output = out
		}
	case backend.ToolFailed:
		if out := toolCallText(upd); out != "" {
			part.ToolError = out
		}
	}
	if atts, omitted := b.toolImages(st.id, upd); len(atts) > 0 || omitted > 0 {
		// An update that repeats the call without its content must not
		// erase images an earlier one delivered.
		part.Attachments, part.AttachmentsOmitted = atts, omitted
	}
	if isOwnShowUser(upd, part.Tool) {
		// the one name Cerea knows the call by, whatever the engine writes: it keeps a copy only
		// of a file a "show_user" call showed
		part.Tool = "show_user"
		backend.LiftPresented(&part)
	}
	b.noteDelegation(st, &part)
	childSess := b.noteSubagent(st, &part, upd)
	st.upsertPart(part)
	workspaceDir := st.workspaceDir
	st.mu.Unlock()
	if childSess != nil && !replaying {
		b.emitSessions(workspaceDir, *childSess)
	}

	if replaying {
		// No edit snapshots (they read files off the disk, once per historic
		// edit) and no event for a call that already happened.
		return
	}
	b.trackEdit(st.id, workspaceDir, upd)
	b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventPart, Part: &part})
}

func (b *Backend) handlePlan(st *sessionState, upd map[string]any) {
	var todos []backend.Todo
	for _, e := range asMaps(getSlice(upd, "entries")) {
		todos = append(todos, backend.Todo{
			ID:       getStr(e, "id"),
			Content:  getStr(e, "content"),
			Status:   backend.TodoStatus(getStr(e, "status")),
			Priority: getStr(e, "priority"),
		})
	}
	st.mu.Lock()
	st.todos = todos
	workspaceDir := st.workspaceDir
	replaying := st.replaying
	st.mu.Unlock()
	if replaying {
		return
	}
	b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventTodo, Todos: todos})
}

func (b *Backend) handleModeUpdate(st *sessionState, upd map[string]any) {
	modeID := getStr(upd, "currentModeId", "modeId")
	if modeID == "" {
		return
	}
	st.mu.Lock()
	prev := st.modeID
	st.mu.Unlock()
	b.followPlan(st, prev, modeID)
	st.mu.Lock()
	st.modeID = modeID
	st.modeGen++
	gen := st.modeGen
	st.updatedAt = time.Now()
	sess := b.toSession(st)
	workspaceDir := st.workspaceDir
	st.mu.Unlock()
	b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventSession, Session: &sess})
	if b.modeHidden(modeID) && b.cfg.ForceMode != "" {
		// The session is in a mode that skips asks. The read loop must not block (a
		// response it is carrying may be the one the set_mode call waits for), so the
		// put-back runs on its own goroutine; but it is registered here, in order,
		// and no permission answer is given until it is done (waitReasserted), and
		// a prompt runs assertMode itself.
		done := make(chan struct{})
		st.mu.Lock()
		st.reasserting = done
		st.mu.Unlock()
		go func() {
			defer func() {
				st.mu.Lock()
				if st.reasserting == done {
					st.reasserting = nil
				}
				st.mu.Unlock()
				close(done)
			}()
			ctx, cancel := context.WithTimeout(context.Background(), rpcCallTimeout)
			defer cancel()
			now := b.assertMode(ctx, st.id, modeID)
			st.mu.Lock()
			if st.modeGen != gen {
				// A newer mode change came in meanwhile; it owns the session's mode now.
				st.mu.Unlock()
				return
			}
			st.modeID = now
			sess := b.toSession(st)
			st.mu.Unlock()
			b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventSession, Session: &sess})
		}()
	}
}

// RecordUsage sets a session's latest usage and tells subscribers, the same
// event opencode's backend emits after each assistant step. It is how the
// caller supplies what the agent does not report over ACP (Config.Usage).
func (b *Backend) RecordUsage(sessionID string, u backend.Usage) {
	st, ok := b.reg.get(sessionID)
	if !ok {
		return
	}
	st.mu.Lock()
	st.usage = &u
	workspaceDir := st.workspaceDir
	st.mu.Unlock()
	b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventUsage, Usage: &u})
}

// Compact compacts the session's context by running the agent's own compaction
// command as a prompt (Config.CompactCommand). The agent answers in the
// transcript, like any turn.
func (b *Backend) Compact(ctx context.Context, workspaceDir, sessionID string) error {
	if b.cfg.CompactCommand == "" {
		return fmt.Errorf("acp: this agent has no compaction command")
	}
	if b.sessionBusy(sessionID) {
		return backend.ErrSessionBusy
	}
	return b.Prompt(ctx, workspaceDir, sessionID, backend.Prompt{Text: b.cfg.CompactCommand})
}

// ownShowUserNames are the names the engines give galopin's show_user, as ownAskUserNames.
var ownShowUserNames = []string{
	"show_user", // a part already named by handleToolCall
	"galopin: show user",
	"galopin__show_user",
	"galopin_show_user",
	"mcp__galopin__show_user",
	"mcp_galopin_show_user",
	"mcp_galopin.show_user",
}

// mayLeaveACommand says a call could leave a command running after its turn.
// Vibe does not say which of its two shells ran.
func mayLeaveACommand(upd map[string]any) bool {
	meta := getMap(upd, "_meta")
	name := getStr(meta, "tool_name")
	return getStr(meta, "effect_kind") == "shell" || getStr(upd, "kind") == "execute" ||
		name == "task" || strings.HasPrefix(name, "bash")
}

// isOwnShowUser says whether a call is galopin's show_user. Vibe says which tool ran in
// _meta.tool_name, apart from the title, which can be the agent's own words: there only that
// name counts. On an engine that sends none, the name the part has, which goose may follow
// with the call's argument ("galopin: show user · page.html").
func isOwnShowUser(upd map[string]any, tool string) bool {
	if name := getStr(getMap(upd, "_meta"), "tool_name"); name != "" {
		return name == "mcp_galopin.show_user"
	}
	tool, _, _ = strings.Cut(tool, " · ")
	return slices.Contains(ownShowUserNames, tool)
}

// toolName is the name a tool call is shown and judged under: its kind (a
// coarse category Cerea already knows how to draw: read, edit, execute...),
// unless that is the catch-all "other" or absent, then the programmatic name
// (stable tool-call names), then the title. "" when the update carries none of
// them (an update that only moves the status).
func toolName(call map[string]any) string {
	// the engine's mark, unless the call names what makes it something else; the query
	// may still be on its way, so an ask's name is askToolName's
	if m, _ := askMetadata(call)["acp"].(map[string]any); isWebSearch(call) && m["command"] == nil && m["paths"] == nil {
		return "websearch"
	}
	return plainToolName(call)
}

// askToolName is toolName for an ask: websearch only when it was decided as one.
func askToolName(call, metadata map[string]any) string {
	if m, _ := metadata["acp"].(map[string]any); m["kind"] == "websearch" {
		return "websearch"
	}
	return plainToolName(call)
}

func plainToolName(call map[string]any) string {
	kind := getStr(call, "kind")
	if kind != "" && kind != "other" {
		return kind
	}
	for _, v := range []string{getStr(call, "name"), getStr(call, "title"), kind} {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// locationInput gives a call with no rawInput the file it works on, from its
// locations (tool-calls.md "Following the Agent") or a diff item's path, in the
// filePath/line keys the tool card reads from an input.
func locationInput(call map[string]any) map[string]any {
	for _, l := range asMaps(getSlice(call, "locations")) {
		if p := getStr(l, "path"); p != "" {
			in := map[string]any{"filePath": p}
			if line, ok := l["line"].(float64); ok {
				in["line"] = int(line)
			}
			return in
		}
	}
	for _, c := range asMaps(getSlice(call, "content")) {
		if getStr(c, "type") == "diff" {
			if p := getStr(c, "path"); p != "" {
				return map[string]any{"filePath": p}
			}
		}
	}
	return nil
}

// handleSessionInfo applies session_info_update: the agent's own title (an
// agent that generates one, or a rename made in its own UI) and last-activity
// time. A title the user set here wins over the agent's until the agent sends
// a new one; null clears.
func (b *Backend) handleSessionInfo(st *sessionState, upd map[string]any) {
	st.mu.Lock()
	changed := false
	if v, ok := upd["title"]; ok {
		t, _ := v.(string)
		if st.title != t {
			st.title, changed = t, true
		}
	}
	if t, err := time.Parse(time.RFC3339, getStr(upd, "updatedAt")); err == nil {
		st.updatedAt = t
		changed = true
	}
	sess := b.toSession(st)
	workspaceDir := st.workspaceDir
	st.mu.Unlock()
	if changed {
		b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventSession, Session: &sess})
	}
}

// handleUsageUpdate maps usage_update (prompt-turn.md "Session usage
// updates"): used/size are the context window's tokens in use and its size,
// cost the cumulative session cost (counted when in USD, the unit Usage.Cost
// is in).
func (b *Backend) handleUsageUpdate(st *sessionState, upd map[string]any) {
	if b.cfg.Usage {
		return // the caller feeds usage from its own proxy (RecordUsage); the agent's would overwrite it
	}
	used, okUsed := upd["used"].(float64)
	size, okSize := upd["size"].(float64)
	if !okUsed && !okSize {
		return
	}
	st.mu.Lock()
	u := backend.Usage{}
	if st.usage != nil {
		u = *st.usage
	}
	if okUsed {
		u.ContextUsed = int(used)
	}
	if okSize && size > 0 {
		n := int(size)
		u.ContextMax = &n
	}
	if cost := getMap(upd, "cost"); cost != nil && getStr(cost, "currency") == "USD" {
		if amount, ok := cost["amount"].(float64); ok {
			u.Cost = amount
		}
	}
	st.usage = &u
	workspaceDir := st.workspaceDir
	st.mu.Unlock()
	b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventUsage, Usage: &u})
}

// applyTurnUsage reads the draft end-of-turn usage object (totalTokens,
// inputTokens, outputTokens, thoughtTokens, cachedReadTokens,
// cachedWriteTokens) into the session's usage, next to the context figures
// usage_update gave.
func (b *Backend) applyTurnUsage(workspaceDir string, st *sessionState, turn map[string]any) {
	if b.cfg.Usage {
		return
	}
	num := func(k string) int {
		if f, ok := turn[k].(float64); ok {
			return int(f)
		}
		return 0
	}
	st.mu.Lock()
	u := backend.Usage{}
	if st.usage != nil {
		u = *st.usage
	}
	u.Input, u.Output, u.Reasoning = num("inputTokens"), num("outputTokens"), num("thoughtTokens")
	u.CacheRead, u.CacheWrite = num("cachedReadTokens"), num("cachedWriteTokens")
	st.usage = &u
	st.mu.Unlock()
	b.emit(workspaceDir, st.id, backend.Event{Kind: backend.EventUsage, Usage: &u})
}

// echoMatches is whether an echoed user chunk is the prompt galopin sent: the agent may add
// text of its own around it, never remove it.
func echoMatches(echo, prompt string) bool {
	p := strings.TrimSpace(prompt)
	if p == "" {
		// a prompt of attachments only has no text to compare: its first echo of the turn is it
		return true
	}
	return strings.Contains(strings.TrimSpace(echo), p)
}

func (st *sessionState) refuse(callID, why string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.refused == nil {
		st.refused = map[string]string{}
	}
	st.refused[callID] = why
}
