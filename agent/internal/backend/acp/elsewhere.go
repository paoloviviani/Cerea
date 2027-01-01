package acp

// A session is the user's, in a terminal as much as here (ADR 0180). galopin
// says when another program seems to have it, and lets go of the ones it is not
// using where the agent locks them (Vibe).

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"galopin/internal/backend"
)

// errOpenElsewhere is Vibe's code for a session another Vibe process has open.
const errOpenElsewhere = -31011

const (
	// timeSlack covers a listing's whole seconds, and what an agent writes of a
	// turn just after it (a title).
	timeSlack = 20 * time.Second
)

func isOpenElsewhere(err error) bool {
	var re *rpcError
	return errors.As(err, &re) && (re.Code == errOpenElsewhere || strings.Contains(strings.ToLower(re.Message), "already open"))
}

// listedUpdatedAt is when the agent says the session last changed, zero if it
// does not say.
func (b *Backend) listedUpdatedAt(ctx context.Context, workspaceDir, sessionID string) time.Time {
	b.infoMu.Lock()
	canList := b.agentCaps.sessionList
	b.infoMu.Unlock()
	conn, err := b.currentConn()
	if !canList || err != nil {
		return time.Time{}
	}
	cursor := ""
	for page := 0; page < maxListPages; page++ {
		params := map[string]any{"cwd": workspaceDir}
		if cursor != "" {
			params["cursor"] = cursor
		}
		callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
		raw, err := conn.call(callCtx, "session/list", params)
		cancel()
		var m map[string]any
		if err != nil || json.Unmarshal(raw, &m) != nil {
			return time.Time{}
		}
		for _, sm := range asMaps(getSlice(m, "sessions")) {
			if getStr(sm, "sessionId", "id") == sessionID {
				t, _ := time.Parse(time.RFC3339, getStr(sm, "updatedAt"))
				return t
			}
		}
		if cursor = getStr(m, "nextCursor"); cursor == "" {
			break
		}
	}
	return time.Time{}
}

// OpenElsewhere implements backend.ElsewhereChecker for an agent that takes no
// lock: the session changed lately, and not by a turn of ours.
func (b *Backend) OpenElsewhere(ctx context.Context, workspaceDir, sessionID string) bool {
	if b.cfg.ElsewhereWindow <= 0 {
		return false
	}
	var ours time.Time
	if st, ok := b.reg.get(sessionID); ok {
		st.mu.Lock()
		running := st.busy || st.draining
		ours = st.wroteAt
		st.mu.Unlock()
		if running {
			return false // the turn is ours
		}
	}
	if kept := b.writes.at(sessionID); kept.After(ours) {
		ours = kept
	}
	at := b.listedUpdatedAt(ctx, workspaceDir, sessionID)
	return !at.IsZero() && time.Since(at) < b.cfg.ElsewhereWindow && (ours.IsZero() || at.After(ours.Add(timeSlack)))
}

// closeIdle lets go of the sessions unused for IdleClose, until ctx ends.
func (b *Backend) closeIdle(ctx context.Context) {
	tick := time.NewTicker(b.cfg.IdleClose / 4)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-b.stopCh:
			return
		case <-tick.C:
		}
		for _, st := range b.reg.all() {
			b.closeIfIdle(ctx, st)
		}
	}
}

// closeIfIdle releases the agent's hold on a session with nothing running or
// waiting in it. The next use opens it again.
func (b *Backend) closeIfIdle(ctx context.Context, st *sessionState) {
	b.infoMu.Lock()
	canClose, canReopen := b.agentCaps.sessionClose, b.agentCaps.sessionResume || b.agentCaps.loadSession
	b.infoMu.Unlock()
	conn, err := b.currentConn()
	if !canClose || !canReopen || err != nil {
		return
	}
	// No open of this session runs meanwhile.
	b.loadMu.Lock()
	defer b.loadMu.Unlock()
	st.mu.Lock()
	idle := st.active && st.parentID == "" && !st.busy && !st.draining && !st.rewinding && !st.replaying &&
		len(st.queue) == 0 && len(st.pending) == 0 && time.Since(st.usedAt) >= b.cfg.IdleClose
	if idle {
		st.active = false
	}
	st.mu.Unlock()
	if !idle {
		return
	}
	callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
	defer cancel()
	if _, err := conn.call(callCtx, "session/close", map[string]any{"sessionId": st.id}); err != nil && !isUnknownSession(err) {
		b.cfg.Logf("acp: session/close %s: %v", st.id, err)
		st.mu.Lock()
		st.active = true
		st.mu.Unlock()
		return
	}
	st.mu.Lock()
	st.closedAt = time.Now()
	st.mu.Unlock()
}

// forgetIfChanged drops the history held of a session closed for being idle
// when a terminal has added to it since, so that it is read again.
func (b *Backend) forgetIfChanged(ctx context.Context, workspaceDir string, st *sessionState) {
	st.mu.Lock()
	closed := st.closedAt
	skip := st.active || st.busy || closed.IsZero() || !st.loaded
	st.mu.Unlock()
	if skip {
		return
	}
	if at := b.listedUpdatedAt(ctx, workspaceDir, st.id); at.After(closed.Add(time.Second)) {
		st.mu.Lock()
		st.loaded, st.lateReplay = false, false
		st.messages, st.todos = nil, nil
		st.msgIndex, st.partIndex, st.partOwner = map[string]int{}, map[string]int{}, map[string]int{}
		st.mu.Unlock()
	}
}

// restoreChoices puts a session the agent opened again back on the mode and
// model it had.
func (b *Backend) restoreChoices(ctx context.Context, workspaceDir string, st *sessionState, now sessionConfig) {
	st.mu.Lock()
	mode, model, closed := st.modeID, st.modelID, st.closedAt
	st.closedAt = time.Time{}
	st.mu.Unlock()
	if closed.IsZero() {
		return
	}
	if mode != "" && mode != now.modeID && !b.modeHidden(mode) {
		if _, err := b.SetMode(ctx, workspaceDir, st.id, mode); err != nil {
			b.cfg.Logf("acp: putting session %s back on mode %s: %v", st.id, mode, err)
		}
	}
	if model != "" && model != now.modelID {
		if _, err := b.SetModel(ctx, workspaceDir, st.id, model); err != nil {
			b.cfg.Logf("acp: putting session %s back on model %s: %v", st.id, model, err)
		}
	}
}

var _ backend.ElsewhereChecker = (*Backend)(nil)
