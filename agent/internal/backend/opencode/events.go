package opencode

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"galopin/internal/backend"
)

const (
	eventStreamMinBackoff = time.Second
	eventStreamMaxBackoff = 30 * time.Second
)

// Subscribe streams every session's events from GET /api/event (SSE, all
// directories; 2.x events, adapted by v2.go). It reconnects on its own with backoff whenever the
// stream ends — including every time opencode itself restarts underneath
// it — for as long as ctx lives; the returned channel only closes when ctx
// is done.
//
// Backend-generated events (a late command failure) merge into the same
// stream through an internal channel, so a subscriber sees one ordered
// event flow per process and needs no second path for them.
func (b *Backend) Subscribe(ctx context.Context) (<-chan backend.BackendEvent, error) {
	out := make(chan backend.BackendEvent, 256)
	sse := make(chan backend.BackendEvent, 256)
	inject := make(chan backend.BackendEvent, 64)
	b.injectMu.Lock()
	b.injectCh = inject
	b.injectMu.Unlock()
	go func() {
		// subscribeLoop closes sse itself when it ends (its own defer); the
		// pump below only drains.
		b.subscribeLoop(ctx, sse)
	}()
	go func() {
		defer close(out)
		for sse != nil || inject != nil {
			select {
			case <-ctx.Done():
				return
			case ev, ok := <-sse:
				if !ok {
					sse = nil
					continue
				}
				if ev.Event.Kind == backend.EventBackground && !b.forwardBackground(&ev) {
					continue
				}
				select {
				case out <- ev:
				case <-ctx.Done():
					return
				}
			case ev, ok := <-inject:
				if !ok {
					inject = nil
					continue
				}
				if ev.Event.Kind == backend.EventBackground && !b.forwardBackground(&ev) {
					continue
				}
				select {
				case out <- ev:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	return out, nil
}

func (b *Backend) subscribeLoop(ctx context.Context, out chan<- backend.BackendEvent) {
	defer close(out)
	delay := eventStreamMinBackoff
	for {
		if ctx.Err() != nil {
			return
		}
		err := b.streamOnce(ctx, out)
		if ctx.Err() != nil {
			return
		}
		b.cfg.Logf("opencode: event stream ended (%v), reconnecting in %s", err, delay)
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		delay *= 2
		if delay > eventStreamMaxBackoff {
			delay = eventStreamMaxBackoff
		}
	}
}

func (b *Backend) streamOnce(ctx context.Context, out chan<- backend.BackendEvent) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, b.baseURL()+"/api/event", nil)
	if err != nil {
		return err
	}
	req.SetBasicAuth("opencode", b.cfg.Password)
	resp, err := b.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	// A reconnect (opencode restarted, or the stream broke) may have missed events: every
	// session galopin knows is asked to re-read its transcript and state.
	b.resyncKnownSessions(out)
	// A change of plugins may be among them: folders with running turns are checked again.
	for _, dir := range b.asm.sessionDirs() {
		b.recheckFloor(dir)
	}
	b.reconcileJobs(ctx, out)

	// Lines are read with a bounded reader, not bufio.Scanner: a tool part
	// carries its images inline as data: URLs, so one message.part.updated
	// line can be tens of MiB, and Scanner's ErrTooLong would end the stream
	// for every session. An oversized line is skipped and its session resynced.
	reader := bufio.NewReaderSize(resp.Body, 64*1024)
	limit := b.cfg.SSEMaxLineBytes
	if limit <= 0 {
		limit = defaultSSEMaxLine
	}
	var dataLines []string
	var oversized *oversizedLine
	flush := func() {
		if oversized != nil {
			b.resyncAfterOversized(oversized, out)
			oversized = nil
		}
		if len(dataLines) == 0 {
			return
		}
		raw := strings.Join(dataLines, "\n")
		dataLines = nil
		b.handleSSEData(ctx, raw, out)
	}
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		line, big, err := readBoundedLine(reader, limit)
		switch {
		case big != nil:
			oversized = big
		case line == "":
			if err == nil {
				flush()
			}
		case strings.HasPrefix(line, "data:"):
			dataLines = append(dataLines, strings.TrimPrefix(strings.TrimPrefix(line, "data:"), " "))
		default:
			// event:/id:/comment lines and anything else are not needed.
		}
		if err != nil {
			flush()
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

// sseFrame is GET /api/event's per-message envelope: {id, type, created,
// location?:{directory}, data}.
type sseFrame struct {
	Type     string  `json:"type"`
	Created  float64 `json:"created"`
	Location struct {
		Directory string `json:"directory"`
	} `json:"location"`
	Data map[string]any `json:"data"`
}

func (b *Backend) handleSSEData(ctx context.Context, raw string, out chan<- backend.BackendEvent) {
	var frame sseFrame
	if json.Unmarshal([]byte(raw), &frame) != nil || frame.Type == "" {
		return
	}
	d := frame.Data
	if d == nil {
		d = map[string]any{}
	}
	sid := getStr(d, "sessionID")
	if sid == "" {
		if f := getMap(d, "form"); f != nil {
			sid = getStr(f, "sessionID")
		}
	}
	dir := frame.Location.Directory
	if loc := getMap(d, "location"); dir == "" && loc != nil {
		dir = getStr(loc, "directory")
	}
	if sid != "" {
		if dir != "" {
			b.asm.mu.Lock()
			b.asm.dirs[sid] = dir
			b.asm.mu.Unlock()
		} else {
			dir = b.sessionDir(ctx, sid)
		}
	}
	// A session's agent or model changed by something other than galopin's own write (a command
	// that names an agent, another client): forget what was applied so the overlay is re-asserted.
	if frame.Type == "session.agent.selected" || frame.Type == "session.model.selected" {
		b.selMu.Lock()
		cur := b.selApplied[sid]
		if frame.Type == "session.agent.selected" && getStr(d, "agent") != cur.agent {
			delete(b.selApplied, sid)
		}
		if m := getMap(d, "model"); frame.Type == "session.model.selected" && m != nil &&
			getStr(m, "providerID")+"/"+getStr(m, "id") != cur.model {
			delete(b.selApplied, sid)
		}
		b.selMu.Unlock()
	}
	if frame.Type == "experimental.job.updated" {
		info := getMap(d, "info")
		if s := getStr(info, "sessionID"); dir == "" && s != "" {
			dir = b.sessionDir(ctx, s)
		}
		b.jobEvent(info, dir, out)
		return
	}
	if frame.Type == "session.deleted" {
		for _, s := range b.forgetJobs(sid) {
			out <- backgroundMarker(dir, s)
		}
	}
	if frame.Type == "plugin.updated" {
		b.recheckFloor(dir)
		return
	}
	if frame.Type == "session.created" || frame.Type == "session.renamed" {
		b.noteDir(dir)
	}
	if frame.Type == "session.renamed" && sid != "" {
		// the 1.x session.updated carried the whole session: read it
		if info := b.fetchSessionInfo(ctx, sid); info != nil {
			for _, be := range b.translateEvent(dir, "session.updated", map[string]any{"info": info}) {
				out <- be
			}
		}
		return
	}
	for _, f := range b.asm.adapt(frame.Type, frame.Created, d) {
		for _, be := range b.translateEvent(dir, f.typ, f.props) {
			out <- be
		}
	}
}

// translateEvent turns one opencode SSE payload into zero or more
// normalized BackendEvents. Unknown types are dropped (PROTOCOL.md §5:
// unknown event kinds are ignored by both sides).
func (b *Backend) translateEvent(directory, typ string, props map[string]any) []backend.BackendEvent {
	sessionID := getStr(props, "sessionID", "sessionId", "id")

	wrap := func(sessionID string, ev backend.Event) backend.BackendEvent {
		return backend.BackendEvent{WorkspaceDir: directory, SessionID: sessionID, Event: ev}
	}

	switch typ {
	case "session.created", "session.updated":
		info := getMap(props, "info")
		if info == nil {
			info = props
		}
		sess := sessionFromMap(info)
		if sess.ID == "" {
			return nil
		}
		sess.SpawnedBy = b.spawnedByFor(sess.ID)
		b.nameUntitled(&sess)
		b.noteSession(sess)
		return []backend.BackendEvent{wrap(sess.ID, backend.Event{Kind: backend.EventSession, Session: &sess})}

	case "session.status":
		status := getMap(props, "status")
		state := getStr(status, "type")
		var s backend.SessionStatus
		var retry *backend.RetryInfo
		switch state {
		case "busy":
			s = backend.StatusBusy
		case "retry":
			s = backend.StatusRetry
			// Why the session waits: the provider's message, the attempt and
			// the next try. The status's `action` (a title/link for the
			// person) is dropped on purpose; nothing in it is forwarded.
			retry = &backend.RetryInfo{
				Attempt: int(getFloat(status, "attempt")),
				Message: clip(getStr(status, "message")),
				Next:    int64(getFloat(status, "next")),
			}
		default:
			s = backend.StatusIdle
			b.diffs.EndTurn(sessionID)
		}
		b.noteTurn(sessionID, s != backend.StatusIdle)
		return []backend.BackendEvent{wrap(sessionID, backend.Event{Kind: backend.EventStatus, Status: s, Retry: retry})}

	case queueFrame:
		// opencode holds a prompt steered into a running turn in its inbox: show it as waiting
		// (under the clientMessageId it was sent with) until the engine takes it.
		w, _ := props["waiting"].([]waitingPrompt)
		queued := make([]backend.QueuedPrompt, 0, len(w))
		for _, p := range w {
			queued = append(queued, backend.QueuedPrompt{ID: b.queuedID(p.inboxID), Text: p.text, Files: p.files})
		}
		return []backend.BackendEvent{wrap(sessionID, backend.Event{Kind: backend.EventQueue, Queued: queued})}

	case "session.idle":
		b.diffs.EndTurn(sessionID)
		b.noteTurn(sessionID, false)
		return []backend.BackendEvent{wrap(sessionID, backend.Event{Kind: backend.EventStatus, Status: backend.StatusIdle})}

	case "session.error":
		errObj := getMap(props, "error")
		// A Stop is not a failure (PROTOCOL.md §7): opencode records the abort
		// on the message, the transcript mapping drops it there too, and the
		// idle that follows ends the turn like a normal finish.
		if isAbortedError(errObj) {
			return nil
		}
		message, code := errorDetail(errObj)
		return []backend.BackendEvent{wrap(sessionID, backend.Event{
			Kind:         backend.EventError,
			ErrorMessage: message,
			ErrorCode:    code,
		})}

	case "session.diff":
		// Surfaced through the Differ capability's own poll (session.diff
		// op), not the event stream — opencode tells us a diff changed, but
		// the normalized Event set has no diff-content event; dropped here
		// deliberately rather than approximated.
		return nil

	case "message.updated":
		info := getMap(props, "info")
		if info == nil {
			return nil
		}
		msg := messageFromMap(info)
		if msg.ID == "" {
			return nil
		}
		sid := getStr(info, "sessionID", "sessionId")
		if sid == "" {
			sid = sessionID
		}
		b.resolveClientMessageID(sid, &msg)
		events := []backend.BackendEvent{wrap(sid, backend.Event{Kind: backend.EventMessage, Message: &msg})}
		if msg.Role == "assistant" {
			b.noteSessionModel(sid, info)
			if u := usageFromMessageMap(info); u != nil {
				b.fillContextMax(info, u)
				b.setSessionUsage(sid, u)
				events = append(events, wrap(sid, backend.Event{Kind: backend.EventUsage, Usage: u}))
			}
		}
		return events

	case "message.part.updated":
		partMap := getMap(props, "part")
		if partMap == nil {
			return nil
		}
		sid := getStr(partMap, "sessionID", "sessionId")
		if sid == "" {
			sid = sessionID
		}
		part := b.mapPart(sid, partMap)
		b.trackEdit(directory, sid, part)
		evs := []backend.BackendEvent{wrap(sid, backend.Event{Kind: backend.EventPart, Part: &part})}
		// opencode 2 has no todo.updated: the list is whatever the latest
		// todowrite call says (its input holds the whole list).
		if todos, ok := todosFromPart(part); ok {
			evs = append(evs, wrap(sid, backend.Event{Kind: backend.EventTodo, Todos: todos}))
		}
		return evs

	case "message.part.delta":
		return []backend.BackendEvent{wrap(sessionID, backend.Event{
			Kind:      backend.EventDelta,
			MessageID: getStr(props, "messageID", "messageId"),
			PartID:    getStr(props, "partID", "partId"),
			Field:     getStr(props, "field"),
			Delta:     getStr(props, "delta"),
		})}

	case "message.part.removed":
		return []backend.BackendEvent{wrap(sessionID, backend.Event{
			Kind:      backend.EventPartRemoved,
			MessageID: getStr(props, "messageID", "messageId"),
			PartID:    getStr(props, "partID", "partId"),
		})}

	case "permission.asked":
		req := permissionFromMap(props)
		if req.ID == "" {
			return nil
		}
		return []backend.BackendEvent{wrap(req.SessionID, backend.Event{Kind: backend.EventPermissionAsked, Request: &req})}

	case "permission.replied":
		return []backend.BackendEvent{wrap(sessionID, backend.Event{
			Kind:      backend.EventPermissionReplied,
			RequestID: getStr(props, "requestID", "requestId"),
			Decision:  backend.Decision(getStr(props, "reply")),
			By:        "user",
		})}

	case "question.asked":
		req := questionRequestFromMap(props)
		if req.id == "" {
			return nil
		}
		return []backend.BackendEvent{wrap(req.sessionID, backend.Event{
			Kind:              backend.EventQuestionAsked,
			QuestionRequestID: req.id,
			Questions:         req.questions,
			QuestionCallID:    req.callID,
		})}

	case "question.replied":
		var answers [][]string
		for _, raw := range getSlice(props, "answers") {
			answers = append(answers, asStrings(raw))
		}
		return []backend.BackendEvent{wrap(sessionID, backend.Event{
			Kind:              backend.EventQuestionResolved,
			QuestionRequestID: getStr(props, "requestID", "requestId"),
			QuestionDecision:  "answered",
			QuestionAnswers:   answers,
		})}

	case "question.rejected":
		return []backend.BackendEvent{wrap(sessionID, backend.Event{
			Kind:              backend.EventQuestionResolved,
			QuestionRequestID: getStr(props, "requestID", "requestId"),
			QuestionDecision:  "rejected",
		})}

	case "todo.updated":
		var todos []backend.Todo
		for _, tm := range asMaps(getSlice(props, "todos")) {
			todos = append(todos, todoFromMap(tm))
		}
		return []backend.BackendEvent{wrap(sessionID, backend.Event{Kind: backend.EventTodo, Todos: todos})}

	case "session.compacted":
		// compaction and revert change the stored transcript: re-read it
		return []backend.BackendEvent{wrap(sessionID, backend.Event{Kind: backend.EventResync})}

	case "server.heartbeat":
		return nil

	default:
		return nil
	}
}

// fillContextMax looks up the model's published context window (cached
// from the last Models() call) and sets u.ContextMax from it, when the
// message names a model this process has seen.
func (b *Backend) fillContextMax(info map[string]any, u *backend.Usage) {
	providerID := getStr(info, "providerID", "providerId")
	modelID := getStr(info, "modelID", "modelId")
	if providerID == "" || modelID == "" {
		return
	}
	b.modelsMu.Lock()
	limit, ok := b.modelLimit[providerID+"/"+modelID]
	b.modelsMu.Unlock()
	if ok {
		max := limit
		u.ContextMax = &max
	}
}

// defaultSSEMaxLine bounds one SSE line. It sits inside the link's own frame
// limit (160 MiB) and above what eight full-size screenshots need inline.
const defaultSSEMaxLine = 128 << 20

// oversizedLine is what is kept of a line past the limit: enough of its head
// to say whose event it was.
type oversizedLine struct {
	head string
	size int
}

// readBoundedLine reads one line (without its newline). A line longer than
// limit is consumed to its end without being kept and reported in big, so the
// stream carries on; err is the reader's, with a final unterminated line still
// returned alongside io.EOF.
func readBoundedLine(r *bufio.Reader, limit int) (line string, big *oversizedLine, err error) {
	var buf []byte
	total := 0
	for {
		chunk, e := r.ReadSlice('\n')
		total += len(chunk)
		if total <= limit {
			buf = append(buf, chunk...)
		} else {
			if big == nil {
				buf = append(buf, chunk...)
				head := buf
				if len(head) > 64*1024 {
					head = head[:64*1024]
				}
				big = &oversizedLine{head: string(head)}
				buf = nil
			}
		}
		if e == bufio.ErrBufferFull {
			continue
		}
		err = e
		break
	}
	if big != nil {
		big.size = total
		return "", big, err
	}
	return strings.TrimRight(string(buf), "\r\n"), nil, err
}

var (
	sseSessionRe   = regexp.MustCompile(`"sessionI[Dd]":"([^"]+)"`)
	sseDirectoryRe = regexp.MustCompile(`"directory":"((?:[^"\\]|\\.)*)"`)
)

// resyncAfterOversized drops the unreadable event and asks for the session's
// transcript to be re-read, so what it carried (the images, the tool's final
// state) arrives through the snapshot path instead. The session is named by
// the head of the line; a line that never says is only logged.
func (b *Backend) resyncAfterOversized(o *oversizedLine, out chan<- backend.BackendEvent) {
	m := sseSessionRe.FindStringSubmatch(o.head)
	b.cfg.Logf("opencode: skipped an oversized event line (%d bytes)", o.size)
	if m == nil {
		return
	}
	dir := ""
	if d := sseDirectoryRe.FindStringSubmatch(o.head); d != nil {
		var s string
		if json.Unmarshal([]byte(`"`+d[1]+`"`), &s) == nil {
			dir = s
		}
	}
	out <- backend.BackendEvent{WorkspaceDir: dir, SessionID: m[1], Event: backend.Event{Kind: backend.EventResync}}
}

// resyncKnownSessions announces EventResync for every session seen so far, from the second
// connection of the event stream on (the first has nothing behind it).
func (b *Backend) resyncKnownSessions(out chan<- backend.BackendEvent) {
	b.asm.mu.Lock()
	first := !b.asm.connected
	b.asm.connected = true
	dirs := make(map[string]string, len(b.asm.dirs))
	for sid, dir := range b.asm.dirs {
		dirs[sid] = dir
	}
	b.asm.mu.Unlock()
	if first {
		return
	}
	for sid, dir := range dirs {
		out <- backend.BackendEvent{WorkspaceDir: dir, SessionID: sid, Event: backend.Event{Kind: backend.EventResync}}
	}
}
