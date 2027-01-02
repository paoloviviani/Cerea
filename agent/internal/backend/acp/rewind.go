package acp

// Revert, fork and subagents for an agent that has them over ACP extensions (Mistral Vibe
// 3.2.9), checked against the live agent:
//
//   - _rewind/to {sessionId, messageId, restoreFiles} rolls the session back in place to just
//     before a user message (it and everything after leave the history; the files the later
//     turns changed are restored). It answers {messageContent, restoredPaths, restoreErrors}.
//     There is no undo: Revert is offered without Unrevert. _rewind/preview {sessionId,
//     messageId} answers the paths a rewind would restore.
//   - session/fork {sessionId, cwd, _meta.messageId} copies the history up to and including the
//     turn that a user message starts into a new session (no messageId: all of it).
//   - a subagent is a tool call of kind "think" whose _meta has effect_kind "subagent", agent,
//     task and, once it exists, child_session_id; the child cannot be loaded on its own, so it
//     is a session of galopin's own with the task and, when the agent reports it, the answer.
//
// The ids Cerea names are galopin's. The agent's own entry id for a user message is the
// message id itself in a replayed history. For a live one it arrives in the echo of the
// prompt, from an agent that echoes (Vibe 3.1.3 did; 3.2.9 echoes only to its own VS Code
// extension). Otherwise galopin asks for it when a rewind or fork needs it: session/load on a
// session the agent already holds replays the history, with the ids, without opening it a
// second time (learnEntryIDs).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// galopinUserID matches the ids Prompt gives a user message (a fork whose reload failed holds
// its parent's).
var galopinUserID = regexp.MustCompile(`:t[0-9]+:user$`)

// entryIDLocked is the agent's id for one of the session's user messages (st.mu held).
func (st *sessionState) entryIDLocked(msgID string) (string, error) {
	if id, ok := st.entryIDs[msgID]; ok {
		return id, nil
	}
	if _, ok := st.msgIndex[msgID]; !ok {
		return "", fmt.Errorf("acp: no such message %q in this session", msgID)
	}
	if galopinUserID.MatchString(msgID) {
		return "", fmt.Errorf("acp: this message cannot be rolled back or forked from because the agent does not list it")
	}
	return msgID, nil // a replayed message carries the agent's own id
}

// turnUserLocked is the user message that starts msgID's turn, the one at or before it (st.mu
// held); "" when there is none.
func (st *sessionState) turnUserLocked(msgID string) string {
	start, ok := st.msgIndex[msgID]
	if !ok {
		return ""
	}
	for i := start; i >= 0; i-- {
		if st.messages[i].Message.Role == "user" {
			return st.messages[i].Message.ID
		}
	}
	return ""
}

// ensureActive reopens a session the agent no longer holds (it restarted since): rewind and
// fork act on the agent's live session.
func (b *Backend) ensureActive(ctx context.Context, workspaceDir string, st *sessionState) error {
	st.mu.Lock()
	active := st.active
	st.mu.Unlock()
	if active {
		return nil
	}
	return b.openSession(ctx, workspaceDir, st, false)
}

// replayedUser is one user message of the history the agent replays: its id and its text.
type replayedUser struct{ id, text string }

// addReplayedUser folds one user_message_chunk into list, one entry per message id, in order.
// A chunk that is not text still names its message.
func addReplayedUser(list []replayedUser, upd map[string]any) []replayedUser {
	id := getStr(upd, "messageId", "messageID")
	if id == "" {
		return list
	}
	i := slices.IndexFunc(list, func(r replayedUser) bool { return r.id == id })
	if i < 0 {
		i, list = len(list), append(list, replayedUser{id: id})
	}
	if content := getMap(upd, "content"); getStr(content, "type") == "text" {
		list[i].text += getStr(content, "text")
	}
	return list
}

// namedUser is one of galopin's user messages being paired: its text, and the agent's id for
// it when that is already known.
type namedUser struct{ text, id string }

// pairUserMessages gives, for each of galopin's user messages (in order), the agent's id from
// the replayed ones, or "" when it cannot be told. A wrong id would roll back the wrong turn
// and delete files, so it is strict: one greedy in-order pairing from the start and one from
// the end (a message that matches nothing is skipped), and an id counts only when both give
// it. A message whose id is already known pairs with that one only, and no other pairs across
// it.
func pairUserMessages(mine []namedUser, theirs []replayedUser) []string {
	at := make([]int, len(mine)) // where each known id is in theirs, -1 otherwise
	for i, m := range mine {
		at[i] = -1
		if m.id != "" {
			at[i] = slices.IndexFunc(theirs, func(r replayedUser) bool { return r.id == m.id })
		}
	}
	matches := func(i, k int) bool {
		if mine[i].id != "" {
			return theirs[k].id == mine[i].id
		}
		if slices.Contains(at, k) {
			return false
		}
		if strings.TrimSpace(mine[i].text) == "" {
			return strings.TrimSpace(theirs[k].text) == ""
		}
		return holdsBlock(theirs[k].text, mine[i].text)
	}
	forward := make([]int, len(mine))
	next := 0
	for i := range mine {
		forward[i] = -1
		end := len(theirs) // no further than the next known message
		for j := i + 1; j < len(mine); j++ {
			if at[j] >= 0 {
				end = at[j]
				break
			}
		}
		if at[i] >= 0 {
			end = len(theirs)
		}
		for k := next; k < end; k++ {
			if matches(i, k) {
				forward[i], next = k, k+1
				break
			}
		}
	}
	ids := make([]string, len(mine))
	prev := len(theirs) - 1
	for i := len(mine) - 1; i >= 0; i-- {
		first := 0 // no further back than the previous known message
		for j := i - 1; j >= 0; j-- {
			if at[j] >= 0 {
				first = at[j] + 1
				break
			}
		}
		if at[i] >= 0 {
			first = 0
		}
		for k := prev; k >= first; k-- {
			if matches(i, k) {
				prev = k - 1
				if forward[i] == k {
					ids[i] = theirs[k].id
				}
				break
			}
		}
	}
	return ids
}

// holdsBlock says whether a replayed message holds the prompt as a whole block: Vibe joins a
// prompt's text blocks (a preface, the person's text, a note on an attachment) with a blank
// line. Text that merely contains the prompt is another message ("/help" in "what /help says").
func holdsBlock(replayed, prompt string) bool {
	return strings.Contains("\n\n"+strings.TrimSpace(replayed)+"\n\n", "\n\n"+strings.TrimSpace(prompt)+"\n\n")
}

// learnEntryIDs asks the agent for the ids of the session's user messages when msgID, about to
// be rolled back to or forked from, has none: an agent that does not echo the prompt names a
// message only in a replay. session/load on a session the agent holds live replays it without
// opening it again, so this runs after ensureActive, with the session reserved (no turn). The
// replay only names messages: handleNotify keeps it out of the transcript and the stream.
func (b *Backend) learnEntryIDs(ctx context.Context, workspaceDir string, st *sessionState, msgID string) error {
	b.infoMu.Lock()
	canLoad := b.agentCaps.loadSession
	b.infoMu.Unlock()
	b.loadMu.Lock() // no other load, and so no trimReplays, while this one runs
	defer b.loadMu.Unlock()
	var theirs []replayedUser
	st.mu.Lock()
	idx, known := st.msgIndex[msgID]
	// A session the agent does not hold would be opened by this load, without galopin's tools.
	need := canLoad && st.active && known && st.messages[idx].Message.Role == "user" &&
		galopinUserID.MatchString(msgID) && st.entryIDs[msgID] == ""
	if need {
		st.naming = &theirs
	}
	st.mu.Unlock()
	if !need {
		return nil
	}
	defer func() {
		st.mu.Lock()
		st.naming = nil
		st.mu.Unlock()
	}()
	conn, err := b.currentConn()
	if err != nil {
		return err
	}
	if err := b.prepareLoad(context.WithoutCancel(ctx), workspaceDir, st, conn); err != nil {
		return err
	}
	// No MCP endpoint: the agent ignores the servers of a session it holds. Not cancelled with
	// the caller: a replay still arriving after this returns would be taken for new messages.
	params := map[string]any{"sessionId": st.id, "cwd": workspaceDir, "mcpServers": []any{}}
	if meta := b.sessionMeta(workspaceDir); len(meta) > 0 {
		params["_meta"] = meta
	}
	callCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), loadTimeout)
	defer cancel()
	if _, err := conn.call(callCtx, "session/load", params); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			st.mu.Lock()
			st.lateReplay = true
			st.mu.Unlock()
		}
		return fmt.Errorf("acp: the agent could not list the session's messages: %w", err)
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	var mine []namedUser
	var ids []string // galopin's ids, as mine
	for _, e := range st.messages {
		if e.Message.Role != "user" {
			continue
		}
		m := namedUser{id: st.entryIDs[e.Message.ID]}
		if m.id == "" && !galopinUserID.MatchString(e.Message.ID) {
			m.id = e.Message.ID // a replayed message carries the agent's own id
		}
		for _, p := range e.Parts {
			if p.Type == backend.PartText {
				m.text += p.Text
			}
		}
		mine, ids = append(mine, m), append(ids, e.Message.ID)
	}
	for i, entry := range pairUserMessages(mine, theirs) {
		if entry != "" && mine[i].id == "" {
			st.entryIDs[ids[i]] = entry
		}
	}
	return nil
}

// reserve takes the session for a rewind or fork: no prompt (queued instead), command or
// compaction runs while it is held, and nothing else can start one.
func (st *sessionState) reserveLocked() error {
	if st.busy || st.draining || st.rewinding {
		return backend.ErrSessionBusy
	}
	st.rewinding = true
	return nil
}

func (b *Backend) release(workspaceDir string, st *sessionState) {
	st.mu.Lock()
	st.rewinding = false
	st.mu.Unlock()
	b.drainQueue(workspaceDir, st) // what was queued meanwhile goes out now
}

// checkRewindPaths refuses a rewind whose file restore would reach beyond the workspace: the
// agent writes and deletes these paths itself, with no gate of galopin's in between, so each
// one must be inside the workspace, not protected, not (now) a symlink or other non-regular
// file, and reached through no symlinked directory.
func (b *Backend) checkRewindPaths(workspaceDir string, paths []string) error {
	root, err := filepath.EvalSymlinks(workspaceDir)
	if err != nil {
		return fmt.Errorf("acp: the workspace cannot be resolved: %w", err)
	}
	inside := func(p string) bool {
		rel, err := filepath.Rel(root, p)
		return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
	}
	var bad []string
	for _, raw := range paths {
		p := raw
		if !filepath.IsAbs(p) {
			p = filepath.Join(workspaceDir, p)
		}
		p = filepath.Clean(p)
		ok := true
		if b.cfg.Protect != nil && (b.cfg.Protect(workspaceDir, p) || b.cfg.Protect(root, p)) {
			ok = false
		}
		if ok {
			if fi, err := os.Lstat(p); err == nil && !fi.Mode().IsRegular() {
				ok = false
			}
		}
		if ok {
			// the deepest part that exists, resolved, must still be inside the workspace
			dir := filepath.Dir(p)
			for {
				if real, err := filepath.EvalSymlinks(dir); err == nil {
					ok = inside(real)
					break
				}
				next := filepath.Dir(dir)
				if next == dir {
					ok = false
					break
				}
				dir = next
			}
		}
		if ok && !inside(p) && !inside(strings.Replace(p, workspaceDir, root, 1)) {
			ok = false
		}
		if !ok {
			bad = append(bad, raw)
		}
	}
	if len(bad) > 0 {
		if len(bad) > 5 {
			bad = append(bad[:5], "...")
		}
		return fmt.Errorf("acp: the rollback would restore files outside this workspace, in a protected place or through a symlink, so it was not done: %s", strings.Join(bad, ", "))
	}
	return nil
}

// rewindPlan is what a rewind to messageID would do: the agent's entry id for the message
// and the files it would restore, refused if any may not be written. On success the session
// is reserved, and the caller calls done. A running preview is waited for, not refused.
func (b *Backend) rewindPlan(ctx context.Context, workspaceDir, sessionID, messageID string, preview bool) (st *sessionState, entry string, paths []string, done func(), err error) {
	if !b.cfg.Rewind {
		return nil, "", nil, nil, fmt.Errorf("acp: this agent cannot roll a session back")
	}
	st, ok := b.reg.get(sessionID)
	if !ok {
		return nil, "", nil, nil, unknownSession(sessionID)
	}
	st.mu.Lock()
	for st.previewing != nil {
		running := st.previewing
		st.mu.Unlock()
		select {
		case <-running:
		case <-ctx.Done():
			return nil, "", nil, nil, ctx.Err()
		}
		st.mu.Lock()
	}
	if st.parentID != "" {
		st.mu.Unlock()
		return nil, "", nil, nil, fmt.Errorf("acp: a subagent's session cannot be rolled back")
	}
	if err := st.reserveLocked(); err != nil {
		st.mu.Unlock()
		return nil, "", nil, nil, err
	}
	var mine chan struct{}
	if preview {
		mine = make(chan struct{})
		st.previewing = mine
	}
	st.mu.Unlock()
	done = func() {
		// release first: what was queued goes out before anything that waited
		b.release(workspaceDir, st)
		if mine != nil {
			st.mu.Lock()
			if st.previewing == mine {
				st.previewing = nil
			}
			st.mu.Unlock()
			close(mine)
		}
	}
	defer func() {
		if err != nil {
			done()
		}
	}()
	if err = b.ensureActive(ctx, workspaceDir, st); err != nil {
		return
	}
	if err = b.learnEntryIDs(ctx, workspaceDir, st, messageID); err != nil {
		return
	}
	st.mu.Lock()
	idx, known := st.msgIndex[messageID]
	if !known || st.messages[idx].Message.Role != "user" {
		st.mu.Unlock()
		err = fmt.Errorf("acp: %q is not a user message of this session", messageID)
		return
	}
	entry, err = st.entryIDLocked(messageID)
	st.mu.Unlock()
	if err != nil {
		return
	}
	conn, err := b.currentConn()
	if err != nil {
		return
	}
	callCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	// What the rewind would write is checked first: the agent restores files itself.
	raw, err := conn.call(callCtx, "_rewind/preview", map[string]any{"sessionId": sessionID, "messageId": entry})
	if err != nil {
		err = fmt.Errorf("acp: rewind preview: %w", err)
		return
	}
	var prev struct {
		Paths []string `json:"paths"`
	}
	_ = json.Unmarshal(raw, &prev)
	paths = prev.Paths
	err = b.checkRewindPaths(workspaceDir, paths)
	return
}

// RevertPreview implements backend.RevertPreviewer.
func (b *Backend) RevertPreview(ctx context.Context, workspaceDir, sessionID, messageID string) ([]string, error) {
	_, _, paths, done, err := b.rewindPlan(ctx, workspaceDir, sessionID, messageID, true)
	if err != nil {
		return nil, err
	}
	defer done()
	return workspaceRelative(workspaceDir, paths), nil
}

// workspaceRelative names paths checkRewindPaths let through relative to the workspace, with
// forward slashes, sorted, each once. The agent may name them under the resolved root.
func workspaceRelative(workspaceDir string, paths []string) []string {
	root, err := filepath.EvalSymlinks(workspaceDir)
	if err != nil {
		root = workspaceDir
	}
	out := []string{}
	for _, p := range paths {
		if !filepath.IsAbs(p) {
			p = filepath.Join(workspaceDir, p)
		}
		rel, err := filepath.Rel(workspaceDir, p)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			if rel, err = filepath.Rel(root, p); err != nil {
				continue
			}
		}
		out = append(out, filepath.ToSlash(rel))
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// Revert implements backend.Reverter over the agent's rewind.
func (b *Backend) Revert(ctx context.Context, workspaceDir, sessionID, messageID string) error {
	st, entry, _, done, err := b.rewindPlan(ctx, workspaceDir, sessionID, messageID, false)
	if err != nil {
		return err
	}
	defer done()
	conn, err := b.currentConn()
	if err != nil {
		return err
	}
	callCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	raw, err := conn.call(callCtx, "_rewind/to", map[string]any{"sessionId": sessionID, "messageId": entry, "restoreFiles": true})
	if err != nil {
		return fmt.Errorf("acp: rewind: %w", err)
	}
	var res struct {
		RestoreErrors []any `json:"restoreErrors"`
	}
	_ = json.Unmarshal(raw, &res)
	st.mu.Lock()
	st.truncateFromLocked(messageID)
	st.mu.Unlock()
	if len(res.RestoreErrors) > 0 {
		var msgs []string
		for _, e := range res.RestoreErrors {
			msgs = append(msgs, fmt.Sprint(e))
		}
		return &backend.PartialRevertError{Detail: strings.Join(msgs, "; ")}
	}
	return nil
}

// Unrevert implements backend.Reverter: the agent's rewind cannot be undone.
func (b *Backend) Unrevert(context.Context, string, string) error {
	return backend.ErrUnrevertUnsupported
}

// truncateFromLocked drops the message and everything after it (st.mu held) and rebuilds
// the indexes.
func (s *sessionState) truncateFromLocked(msgID string) {
	idx, ok := s.msgIndex[msgID]
	if !ok {
		return
	}
	s.messages = append([]backend.TranscriptEntry(nil), s.messages[:idx]...)
	s.msgIndex = map[string]int{}
	s.partIndex = map[string]int{}
	s.partOwner = map[string]int{}
	for i, e := range s.messages {
		s.msgIndex[e.Message.ID] = i
		for j, p := range e.Parts {
			s.partIndex[p.ID] = j
			s.partOwner[p.ID] = i
		}
	}
	for id := range s.entryIDs {
		if _, kept := s.msgIndex[id]; !kept {
			delete(s.entryIDs, id)
		}
	}
	s.updatedAt = time.Now()
}

// Fork implements backend.Forker: session/fork up to and including the turn messageID belongs
// to ("": the whole session).
func (b *Backend) Fork(ctx context.Context, workspaceDir, sessionID, messageID, title string) (backend.Session, error) {
	if !b.cfg.Fork {
		return backend.Session{}, fmt.Errorf("acp: this agent cannot fork a session")
	}
	st, ok := b.reg.get(sessionID)
	if !ok {
		return backend.Session{}, unknownSession(sessionID)
	}
	st.mu.Lock()
	if st.parentID != "" {
		st.mu.Unlock()
		return backend.Session{}, fmt.Errorf("acp: a subagent's session cannot be forked")
	}
	if err := st.reserveLocked(); err != nil {
		st.mu.Unlock()
		return backend.Session{}, err
	}
	st.mu.Unlock()
	defer b.release(workspaceDir, st)
	if err := b.ensureActive(ctx, workspaceDir, st); err != nil {
		return backend.Session{}, err
	}
	if messageID != "" {
		st.mu.Lock()
		named := st.turnUserLocked(messageID)
		st.mu.Unlock()
		if err := b.learnEntryIDs(ctx, workspaceDir, st, named); err != nil {
			return backend.Session{}, err
		}
	}
	params := map[string]any{"sessionId": sessionID, "cwd": workspaceDir}
	var copied []backend.TranscriptEntry
	copiedIDs := map[string]string{}
	st.mu.Lock()
	cut := len(st.messages)
	if messageID != "" {
		start, ok := st.msgIndex[messageID]
		if !ok {
			st.mu.Unlock()
			return backend.Session{}, fmt.Errorf("acp: no such message %q in this session", messageID)
		}
		// The agent's fork keeps the history up to and including the turn that the named user
		// message starts (checked against 3.2.9): the turn the chosen message belongs to, so the
		// user message at or before it is the one to name. A later turn is left out.
		if named := st.turnUserLocked(messageID); named != "" {
			entry, err := st.entryIDLocked(named)
			if err != nil {
				st.mu.Unlock()
				return backend.Session{}, err
			}
			// the agent reads the message from the request's _meta (checked against 3.2.9; 3.1.3
			// ignored a bare messageId or message_id field and copied the whole history)
			params["_meta"] = map[string]any{"messageId": entry}
			cut = len(st.messages)
			for j := start + 1; j < len(st.messages); j++ {
				if st.messages[j].Message.Role == "user" {
					cut = j
					break
				}
			}
		}
	}
	// The agent holds the fork open already (it cannot be loaded again to replay its history),
	// so galopin's own copy of the history it shares is what the fork's transcript starts from.
	for _, e := range st.messages[:cut] {
		copied = append(copied, backend.TranscriptEntry{Message: e.Message, Parts: append([]backend.Part(nil), e.Parts...)})
		if id, ok := st.entryIDs[e.Message.ID]; ok {
			copiedIDs[e.Message.ID] = id
		}
	}
	st.mu.Unlock()
	servers, ep := b.mcpServers()
	params["mcpServers"] = servers
	conn, err := b.currentConn()
	if err != nil {
		return backend.Session{}, err
	}
	callCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	raw, err := b.callOpen(callCtx, conn, "session/fork", workspaceDir, params)
	if err != nil {
		if ep != nil {
			ep.Revoke()
		}
		return backend.Session{}, fmt.Errorf("acp: session/fork: %w", err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil || getStr(m, "sessionId") == "" {
		if ep != nil {
			ep.Revoke()
		}
		return backend.Session{}, fmt.Errorf("acp: session/fork: no sessionId in the answer")
	}
	id := getStr(m, "sessionId")
	cfg := parseSessionConfig(m, b.cfg.ModelProvider)
	b.startClean(id) // the engine may give out a deleted id again
	child := b.reg.getOrCreate(id, workspaceDir)
	child.mu.Lock()
	child.title = title
	child.modeID = b.assertMode(ctx, id, cfg.modeID)
	child.modelID = cfg.modelID
	child.modeConfigID, child.modelConfigID = cfg.modeConfigID, cfg.modelConfigID
	child.effortConfigID, child.effortNow, child.effortValues = cfg.effortConfigID, cfg.effortID, cfg.effortValues
	child.active, child.loaded = true, true
	// its history is ours: not a terminal's, however recent
	child.wroteAt, child.seenAt = time.Now(), time.Now()
	b.writes.Touch(id)
	for _, e := range copied {
		child.upsertMessage(e.Message)
		for _, p := range e.Parts {
			child.upsertPart(p)
		}
	}
	child.mu.Unlock()
	// the fork keeps the parent's permission word, exceptions and coordination, as a spawned
	// session does: forking is no way to a looser session
	inherited := b.sels.get(sessionID)
	err = b.sels.update(id, func(permrules.Selector) permrules.Selector { return inherited })
	b.adoptMCP(child, ep)
	if err != nil {
		if derr := b.DeleteSession(context.WithoutCancel(ctx), workspaceDir, id); derr != nil {
			b.cfg.Logf("acp: the fork %s, which could not be kept on Plan, was not deleted: %v", id, derr)
		}
		return backend.Session{}, err
	}
	// The agent gives a fork entry ids of its own (checked), so the copied messages carry ids
	// no rewind or fork could name: close the fork and load it again, which replays its
	// history under the agent's ids and replaces galopin's copy. If that fails the copy stands
	// (the history is right; a rewind to a copied message is then refused by the agent).
	b.reopenFork(ctx, workspaceDir, child)
	child.mu.Lock()
	child.title = title // the reload brings the agent's own title back
	child.mu.Unlock()
	b.syncEffort(ctx, workspaceDir, child)
	return b.GetSession(ctx, workspaceDir, id)
}

// reopenFork closes a fork in the agent and loads it again so its history comes back with
// the agent's own ids. Reports whether it worked.
func (b *Backend) reopenFork(ctx context.Context, workspaceDir string, child *sessionState) bool {
	b.infoMu.Lock()
	canClose, canLoad := b.agentCaps.sessionClose, b.agentCaps.loadSession
	b.infoMu.Unlock()
	if !canClose || !canLoad {
		return false
	}
	conn, err := b.currentConn()
	if err != nil {
		return false
	}
	callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
	_, err = conn.call(callCtx, "session/close", map[string]any{"sessionId": child.id})
	cancel()
	if err != nil {
		return false
	}
	child.mu.Lock()
	// the copy is kept aside: a load that fails (the replay clears the transcript first) must
	// not leave the fork with an empty history
	kept := struct {
		messages  []backend.TranscriptEntry
		msgIndex  map[string]int
		partIndex map[string]int
		partOwner map[string]int
		todos     []backend.Todo
		entryIDs  map[string]string
	}{child.messages, child.msgIndex, child.partIndex, child.partOwner, child.todos, child.entryIDs}
	child.active, child.loaded, child.agentHolds = false, false, false
	child.mu.Unlock()
	if err := b.openSession(context.WithoutCancel(ctx), workspaceDir, child, true); err != nil {
		b.cfg.Logf("acp: reloading fork %s: %v", child.id, err)
		child.mu.Lock()
		child.messages, child.msgIndex, child.partIndex, child.partOwner = kept.messages, kept.msgIndex, kept.partIndex, kept.partOwner
		child.todos, child.entryIDs = kept.todos, kept.entryIDs
		child.loaded, child.replaying = true, false // active stays false: the next prompt reopens it
		child.mu.Unlock()
		return false
	}
	return true
}

// noteSubagent turns a subagent's tool call into the parent's "task" card and a child session
// (st.mu held; part is the call as it now stands).
func (b *Backend) noteSubagent(st *sessionState, part *backend.Part, upd map[string]any) *backend.Session {
	if !b.cfg.Subagents {
		return nil
	}
	meta := getMap(upd, "_meta")
	if getStr(meta, "effect_kind") != "subagent" {
		return nil
	}
	task, agent := getStr(meta, "task"), getStr(meta, "agent")
	part.Tool = "task"
	if part.Input == nil {
		part.Input = map[string]any{}
	}
	if task != "" {
		part.Input["prompt"] = task
		if part.Input["description"] == nil {
			part.Input["description"] = firstLine(task, 80)
		}
	}
	if agent != "" {
		part.Input["subagent_type"] = agent
	}
	childID := getStr(meta, "child_session_id")
	if childID == "" {
		return nil
	}
	part.SubtaskSessionID = childID
	response := getStr(meta, "response")
	done := getStr(upd, "status") == "completed" && response != ""
	return b.upsertChildLocked(st, childID, firstLine(task, 80), task, response, done)
}

func firstLine(s string, n int) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if r := []rune(s); len(r) > n {
		s = string(r[:n])
	}
	return s
}

// upsertChildLocked records a subagent as a session of its own under st (st.mu held): the
// task as its prompt and, when known, the answer. It is busy until the answer arrives or the
// parent's turn ends (finishChildrenLocked).
func (b *Backend) upsertChildLocked(st *sessionState, childID, title, task, response string, done bool) *backend.Session {
	child := b.reg.getOrCreate(childID, st.workspaceDir)
	if child == st {
		return nil
	}
	child.mu.Lock()
	defer child.mu.Unlock()
	if child.parentID == "" {
		child.parentID = st.id
		child.title = title
		child.loaded, child.active = true, false
		child.status = backend.StatusBusy
		st.children = append(st.children, childID)
		now := time.Now()
		userID := childID + ":user"
		child.upsertMessage(backend.Message{ID: userID, Role: "user", CreatedAt: now})
		child.upsertPart(backend.Part{ID: userID + ":text", MessageID: userID, Role: "user", Type: backend.PartText, Text: task})
	}
	if response != "" {
		asstID := childID + ":assistant"
		now := time.Now()
		child.upsertMessage(backend.Message{ID: asstID, Role: "assistant", CreatedAt: now, CompletedAt: &now})
		child.upsertPart(backend.Part{ID: asstID + ":text", MessageID: asstID, Role: "assistant", Type: backend.PartText, Text: response})
	}
	if done {
		child.status = backend.StatusIdle
	}
	child.updatedAt = time.Now()
	sess := b.toSession(child)
	return &sess
}

// finishChildrenLocked ends the busy state of a session's subagents when its turn ends
// (st.mu held): the agent says nothing more about a child than its call.
func (b *Backend) finishChildrenLocked(st *sessionState) []backend.Session {
	var changed []backend.Session
	for _, id := range st.children {
		if child, ok := b.reg.get(id); ok && child != st {
			child.mu.Lock()
			if child.status != backend.StatusIdle {
				child.status = backend.StatusIdle
				changed = append(changed, b.toSession(child))
			}
			child.mu.Unlock()
		}
	}
	return changed
}

// emitSessions announces sessions whose state changed (a subagent's status), off the lock.
func (b *Backend) emitSessions(workspaceDir string, sessions ...backend.Session) {
	for i := range sessions {
		s := sessions[i]
		b.emit(workspaceDir, s.ID, backend.Event{Kind: backend.EventSession, Session: &s})
	}
}

// Children implements backend.Childrener.
func (b *Backend) Children(_ context.Context, _, sessionID string) ([]backend.Session, error) {
	st, ok := b.reg.get(sessionID)
	if !ok {
		return nil, nil
	}
	st.mu.Lock()
	ids := append([]string(nil), st.children...)
	st.mu.Unlock()
	var out []backend.Session
	for _, id := range ids {
		if child, ok := b.reg.get(id); ok {
			child.mu.Lock()
			out = append(out, b.toSession(child))
			child.mu.Unlock()
		}
	}
	return out, nil
}

var (
	_ backend.Reverter        = (*Backend)(nil)
	_ backend.RevertPreviewer = (*Backend)(nil)
	_ backend.Forker          = (*Backend)(nil)
	_ backend.Childrener      = (*Backend)(nil)
)
