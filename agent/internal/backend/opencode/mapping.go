package opencode

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"galopin/internal/backend"
)

// millisToTime converts an opencode epoch-millisecond timestamp (0 = unset)
// into a time.Time, leaving the zero value for 0 rather than mapping it to
// the Unix epoch — a Session/Message with no timestamp yet should compare
// as IsZero(), not as 1970.
func millisToTime(ms float64) time.Time {
	if ms <= 0 {
		return time.Time{}
	}
	return time.UnixMilli(int64(ms))
}

// This file maps opencode's own JSON shapes onto the normalized backend
// types. Fields are read defensively (multiple candidate keys, tolerant of
// absence) rather than via strict structs: opencode's server API is not
// covered by a stability guarantee the way its wire protocol version is,
// and a renamed or added field should degrade gracefully instead of
// breaking decoding outright. The IT test (GALOPIN_OPENCODE_IT=1)
// against a real, pinned opencode is what actually pins these shapes; this
// mapping is written from PROTOCOL.md §2's live-verified endpoint notes and
// corrected against that test as needed.

func getStr(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok {
				return s
			}
		}
	}
	return ""
}

func getFloat(m map[string]any, keys ...string) float64 {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			switch n := v.(type) {
			case float64:
				return n
			case int:
				return float64(n)
			}
		}
	}
	return 0
}

func getInt(m map[string]any, keys ...string) int {
	return int(getFloat(m, keys...))
}

func getBool(m map[string]any, keys ...string) bool {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if b, ok := v.(bool); ok {
				return b
			}
		}
	}
	return false
}

func getMap(m map[string]any, keys ...string) map[string]any {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if sub, ok := v.(map[string]any); ok {
				return sub
			}
		}
	}
	return nil
}

func getSlice(m map[string]any, keys ...string) []any {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.([]any); ok {
				return s
			}
		}
	}
	return nil
}

func asMaps(items []any) []map[string]any {
	out := make([]map[string]any, 0, len(items))
	for _, it := range items {
		if m, ok := it.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func asStrings(v any) []string {
	items, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(items))
	for _, it := range items {
		if s, ok := it.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// maxErrorMessage caps one forwarded error message: a provider that echoes
// its whole request payload must not flood a turn-state line.
const maxErrorMessage = 300

func clip(s string) string {
	runes := []rune(s)
	if len(runes) <= maxErrorMessage {
		return s
	}
	return string(runes[:maxErrorMessage]) + "…"
}

// errorDetail reads one of opencode's error objects ({name, data: {message,
// statusCode?, isRetryable, responseHeaders?, responseBody?, …}}, verified
// against 1.18.34's GET /doc) into the normalized error's message and code
// (PROTOCOL.md §7): the provider's own text under data.message, falling back
// to the object's name, and the HTTP status as the code when present.
// responseHeaders and responseBody may carry account details and are never
// read. Used by both the session.error event mapping and the transcript's
// message error, so a live failure and a reloaded session agree.
func errorDetail(e map[string]any) (message, code string) {
	data := getMap(e, "data")
	message = clip(getStr(data, "message"))
	if message == "" {
		message = clip(getStr(e, "message", "name"))
	}
	if s := getFloat(data, "statusCode"); s >= 100 {
		code = strconv.Itoa(int(s))
	}
	return message, code
}

// isAbortedError reports whether an error object is opencode's record of a
// person pressing Stop: not a failure, and never forwarded as one.
func isAbortedError(e map[string]any) bool {
	return getStr(e, "name") == "MessageAbortedError"
}

// sessionFromMap builds a backend.Session from one entry of GET /session,
// POST /session, or GET /session/:id. WorkspaceID is left empty: opencode
// only knows a filesystem "directory", not the agent's own workspace
// registry id, so the caller (the op dispatcher, which holds both) fills
// it in.
func sessionFromMap(m map[string]any) backend.Session {
	s := backend.Session{
		ID:       getStr(m, "id"),
		Backend:  "opencode",
		Title:    getStr(m, "title"),
		Status:   backend.StatusIdle,
		ParentID: getStr(m, "parentID", "parentId"),
		// The subagent type a task child was started as ("explore",
		// "general", …): what session_list reports as the row's agent.
		Agent: getStr(m, "agent"),
	}
	if t := getMap(m, "time"); t != nil {
		s.CreatedAt = millisToTime(getFloat(t, "created"))
		s.UpdatedAt = millisToTime(getFloat(t, "updated"))
	}
	return s
}

func messageFromMap(m map[string]any) backend.Message {
	msg := backend.Message{
		ID:       getStr(m, "id"),
		Role:     getStr(m, "role"),
		ParentID: getStr(m, "parentID", "parentId"),
	}
	if t := getMap(m, "time"); t != nil {
		msg.CreatedAt = millisToTime(getFloat(t, "created"))
		if ms := getFloat(t, "completed"); ms > 0 {
			completed := millisToTime(ms)
			msg.CompletedAt = &completed
		}
	}
	// An abort is how opencode records a person pressing Stop (session.cancel),
	// not a failure: surfacing it as an error would show a failed turn for a
	// deliberate stop, so it ends the message like a normal finish.
	if e := getMap(m, "error"); e != nil {
		if isAbortedError(e) {
			msg.Aborted = true
		} else {
			msg.Error, _ = errorDetail(e)
		}
	}
	return msg
}

func partFromMap(m map[string]any) backend.Part {
	p := backend.Part{
		ID:        getStr(m, "id"),
		MessageID: getStr(m, "messageID", "messageId"),
		Role:      getStr(m, "role"),
		Type:      backend.PartType(getStr(m, "type")),
	}
	switch p.Type {
	case backend.PartText, backend.PartReason:
		p.Text = getStr(m, "text")
		p.Synthetic = getBool(m, "synthetic")
	case backend.PartTool:
		p.CallID = getStr(m, "callID", "callId")
		p.Tool = getStr(m, "tool")
		// Everything about a tool call's progress lives under "state"
		// (found live — 1.18.31 does not put status/input/output/title at
		// the part's top level): {input, status, output?, title?, time,
		// metadata}. status observed: pending, running, completed.
		state := getMap(m, "state")
		if state == nil {
			state = m
		}
		p.ToolStatus = backend.ToolStatus(getStr(state, "status"))
		// opencode's task tool names the child session it spawned in its
		// metadata; carrying it on the part is what links a subagent to the call.
		if md := getMap(state, "metadata"); md != nil {
			p.SubtaskSessionID = getStr(md, "sessionId", "sessionID")
		}
		p.Title = getStr(state, "title")
		if in := getMap(state, "input"); in != nil {
			p.Input = in
		}
		p.Output = getStr(state, "output")
		if e := getMap(state, "error"); e != nil {
			p.ToolError = getStr(e, "message", "name")
		} else {
			p.ToolError = getStr(state, "error")
		}
	case backend.PartFile:
		p.Mime = getStr(m, "mime")
		p.Filename = getStr(m, "filename")
		p.URL = getStr(m, "url")
	case backend.PartSubtask:
		p.SubtaskSessionID = getStr(m, "sessionID", "sessionId")
		p.Description = getStr(m, "description")
		p.Agent = getStr(m, "agent")
	case backend.PartCompaction:
		p.Auto = getBool(m, "auto")
	}
	return p
}

func permissionFromMap(m map[string]any) backend.PermissionRequest {
	tool := getMap(m, "tool")
	req := backend.PermissionRequest{
		ID:        getStr(m, "id"),
		SessionID: getStr(m, "sessionID", "sessionId"),
		Tool:      getStr(m, "permission", "tool", "type"),
		Title:     getStr(m, "title"),
	}
	if patterns := getSlice(m, "patterns"); patterns != nil {
		for _, p := range patterns {
			if s, ok := p.(string); ok {
				req.Patterns = append(req.Patterns, s)
			}
		}
	}
	if md := getMap(m, "metadata"); md != nil {
		req.Metadata = md
	}
	if tool != nil {
		req.MessageID = getStr(tool, "messageID", "messageId")
		req.CallID = getStr(tool, "callID", "callId")
	}
	if always := getSlice(m, "always"); always != nil {
		for _, a := range always {
			if s, ok := a.(string); ok {
				req.Always = append(req.Always, s)
			}
		}
	}
	return req
}

// questionRequest is question.asked's own payload — kept unexported since
// only events.go's translation needs it (the normalized Event carries its
// fields flattened, per PROTOCOL.md §7's convention for every other request
// kind).
type questionRequest struct {
	id        string
	sessionID string
	callID    string
	questions []backend.QuestionItem
}

// questionRequestFromMap parses one question.asked event's properties,
// verified live against opencode 1.18.31's built-in "question" tool:
// {id, sessionID, questions: [{question, header, options, multiple}],
// tool: {messageID, callID}}.
func questionRequestFromMap(m map[string]any) questionRequest {
	req := questionRequest{
		id:        getStr(m, "id"),
		sessionID: getStr(m, "sessionID", "sessionId"),
	}
	if tool := getMap(m, "tool"); tool != nil {
		req.callID = getStr(tool, "callID", "callId")
	}
	for _, qm := range asMaps(getSlice(m, "questions")) {
		req.questions = append(req.questions, questionItemFromMap(qm))
	}
	return req
}

func questionItemFromMap(m map[string]any) backend.QuestionItem {
	item := backend.QuestionItem{
		Question:    getStr(m, "question"),
		Header:      getStr(m, "header"),
		MultiSelect: getBool(m, "multiple"),
	}
	for _, om := range asMaps(getSlice(m, "options")) {
		item.Options = append(item.Options, backend.QuestionOption{
			Label:       getStr(om, "label"),
			Description: getStr(om, "description"),
		})
	}
	return item
}

// modeFromAgentMap converts one GET /agent entry, returning ok=false for
// anything that is not a user-facing primary mode (PROTOCOL.md §2's
// "modes = entries with mode 'primary', hide compaction/summary/title").
func modeFromAgentMap(m map[string]any) (backend.Mode, bool) {
	// 2.x: id is the agent's identifier ("build"), name its display name ("Build").
	id := getStr(m, "id", "name")
	mode := getStr(m, "mode")
	if mode != "primary" {
		return backend.Mode{}, false
	}
	if getBool(m, "hidden") {
		return backend.Mode{}, false
	}
	switch id {
	case "compaction", "summary", "title":
		return backend.Mode{}, false
	}
	return backend.Mode{ID: id, Label: id, Description: getStr(m, "description"), Model: modelRefString(getMap(m, "model"))}, true
}

func fileDiffFromMap(m map[string]any) backend.FileDiff {
	return backend.FileDiff{
		Path:      getStr(m, "path", "file"),
		Status:    backend.FileDiffStatus(getStr(m, "status")),
		Before:    getStr(m, "before"),
		After:     getStr(m, "after"),
		Additions: getInt(m, "additions"),
		Deletions: getInt(m, "deletions"),
	}
}

func todoFromMap(m map[string]any) backend.Todo {
	st := backend.TodoStatus(getStr(m, "status"))
	switch st {
	case backend.TodoPending, backend.TodoInProgress, backend.TodoCompleted, backend.TodoCancelled:
	default:
		st = backend.TodoPending
	}
	return backend.Todo{
		ID:       getStr(m, "id"),
		Content:  getStr(m, "content"),
		Status:   st,
		Priority: getStr(m, "priority"),
	}
}

// todosFromPart reads the task list out of a todowrite tool part (opencode 2:
// input.todos, the whole list, on a running or completed call). ok is false
// for any other part, a failed call, or an input without a todos array. An
// empty array is a real list (the agent cleared it).
func todosFromPart(p backend.Part) ([]backend.Todo, bool) {
	if p.Type != backend.PartTool || p.Tool != "todowrite" {
		return nil, false
	}
	if p.ToolStatus != backend.ToolRunning && p.ToolStatus != backend.ToolCompleted {
		return nil, false
	}
	raw, ok := p.Input["todos"].([]any)
	if !ok {
		return nil, false
	}
	todos := []backend.Todo{}
	for _, tm := range asMaps(raw) {
		todos = append(todos, todoFromMap(tm))
	}
	return todos, true
}

// usageFromMessageMap builds a Usage from an assistant message's tokens
// object, or nil if it carries none (a user message, or an assistant
// message opencode hasn't attached usage to yet).
func usageFromMessageMap(m map[string]any) *backend.Usage {
	tokens := getMap(m, "tokens")
	if tokens == nil {
		return nil
	}
	u := &backend.Usage{
		Input:     getInt(tokens, "input"),
		Output:    getInt(tokens, "output"),
		Reasoning: getInt(tokens, "reasoning"),
		Cost:      getFloat(m, "cost"),
	}
	if cache := getMap(tokens, "cache"); cache != nil {
		u.CacheRead = getInt(cache, "read")
		u.CacheWrite = getInt(cache, "write")
	}
	u.ContextUsed = u.Input + u.Output + u.Reasoning + u.CacheRead + u.CacheWrite
	// opencode creates each assistant message with all-zero tokens and fills
	// them in when the step finishes. Zero is "not reported yet", never a real
	// context size, so it must not replace the last known usage: the meter
	// otherwise dropped to 0% for the whole of every turn.
	if u.ContextUsed == 0 {
		return nil
	}
	return u
}

// setSessionUsage records sessionID's latest known Usage, observed off the
// event stream (opencode's own session object carries no usage field).
// noteSessionModel remembers the model an assistant message ran on
// (opencode's message info carries providerID and modelID; the session
// object does not).
func (b *Backend) noteSessionModel(sessionID string, info map[string]any) {
	provider, model := getStr(info, "providerID"), getStr(info, "modelID")
	if sessionID == "" || provider == "" || model == "" {
		return
	}
	b.usageMu.Lock()
	b.sessionModel[sessionID] = provider + "/" + model
	b.usageMu.Unlock()
}

// sessionModelOf is noteSessionModel's answer for a session, "" when no
// assistant message of it has been seen since this process started.
func (b *Backend) sessionModelOf(sessionID string) string {
	b.usageMu.Lock()
	defer b.usageMu.Unlock()
	return b.sessionModel[sessionID]
}

func (b *Backend) setSessionUsage(sessionID string, u *backend.Usage) {
	b.usageMu.Lock()
	b.sessionUsage[sessionID] = u
	b.usageMu.Unlock()
}

// withUsage fills s.Usage from the cache setSessionUsage populates, so
// session.get/list carry the latest usage without a Transcript() round trip
// per call. A session untouched by any event since this process started has
// no cache entry yet and keeps s.Usage nil — the caller's Transcript() (or
// session.sync's snapshot) is what backfills that case.
func (b *Backend) withUsage(s backend.Session) backend.Session {
	b.usageMu.Lock()
	s.Usage = b.sessionUsage[s.ID]
	b.usageMu.Unlock()
	s.SpawnedBy = b.spawnedByFor(s.ID)
	return s
}

// fileDiffFromPatch builds a FileDiff from a 2.x diff entry ({file, patch,
// additions, deletions, status}). 2.x reports a unified patch, not the two
// sides, so After is the file as it is now (read from the workspace) and Before
// is that with the patch undone; either is empty where the patch cannot be
// applied (the galopin tracker's own record fills in, see mergeOwnDiffs).
func fileDiffFromPatch(workspaceDir string, m map[string]any) backend.FileDiff {
	d := backend.FileDiff{
		Path:      getStr(m, "file", "path"),
		Status:    backend.FileDiffStatus(getStr(m, "status")),
		Additions: getInt(m, "additions"),
		Deletions: getInt(m, "deletions"),
	}
	patch := getStr(m, "patch")
	abs := d.Path
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(workspaceDir, d.Path)
	}
	if d.Status != backend.FileDeleted {
		if body, err := os.ReadFile(abs); err == nil {
			d.After = string(body)
		}
	}
	switch d.Status {
	case backend.FileAdded:
		d.Before = ""
	default:
		d.Before = unapplyPatch(d.After, patch)
	}
	return d
}

// unapplyPatch reverses a unified diff against after, returning the original
// text; when the hunks do not line up with after it returns "".
func unapplyPatch(after, patch string) string {
	if patch == "" {
		return after
	}
	afterLines := strings.Split(after, "\n")
	var out []string
	pos := 0 // next unconsumed line of afterLines
	lines := strings.Split(patch, "\n")
	for i := 0; i < len(lines); i++ {
		l := lines[i]
		if !strings.HasPrefix(l, "@@") {
			continue
		}
		// @@ -a,b +c,d @@
		var oa, ob, na, nb int
		rest := strings.TrimPrefix(l, "@@ ")
		if end := strings.Index(rest, " @@"); end >= 0 {
			rest = rest[:end]
		}
		fields := strings.Fields(rest)
		if len(fields) != 2 {
			return ""
		}
		parseRange := func(s string) (int, int) {
			s = strings.TrimLeft(s, "+-")
			start, count := 0, 1
			if c := strings.Index(s, ","); c >= 0 {
				start, _ = strconv.Atoi(s[:c])
				count, _ = strconv.Atoi(s[c+1:])
			} else {
				start, _ = strconv.Atoi(s)
			}
			return start, count
		}
		oa, ob = parseRange(fields[0])
		na, nb = parseRange(fields[1])
		_, _ = oa, ob
		_ = nb
		start := na - 1
		if nb == 0 {
			start = na
		}
		if start < pos || start > len(afterLines) {
			return ""
		}
		out = append(out, afterLines[pos:start]...)
		pos = start
		for i++; i < len(lines) && !strings.HasPrefix(lines[i], "@@"); i++ {
			h := lines[i]
			switch {
			case strings.HasPrefix(h, "\\"):
			case strings.HasPrefix(h, "+"):
				if pos >= len(afterLines) {
					return ""
				}
				pos++ // present now, absent before
			case strings.HasPrefix(h, "-"):
				out = append(out, h[1:])
			default:
				if pos >= len(afterLines) {
					return ""
				}
				out = append(out, afterLines[pos])
				pos++
			}
		}
		i--
	}
	out = append(out, afterLines[pos:]...)
	return strings.Join(out, "\n")
}
