package acp

// A session is the user's, in a terminal as much as here (ADR 0180). galopin
// says when another program seems to have it, and lets go of the ones it is not
// using where the agent locks them (Vibe).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

// changed is when the agent's listing says a session last changed, zero if it
// does not say. exact: it is the time of the last message (goose), which neither
// opening a session nor setting its mode moves, as they move goose's updatedAt.
func (b *Backend) changed(ctx context.Context, workspaceDir, sessionID string) (at time.Time, exact bool) {
	b.infoMu.Lock()
	canList := b.agentCaps.sessionList
	b.infoMu.Unlock()
	conn, err := b.currentConn()
	if !canList || err != nil {
		return time.Time{}, false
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
			return time.Time{}, false
		}
		for _, sm := range asMaps(getSlice(m, "sessions")) {
			if getStr(sm, "sessionId", "id") == sessionID {
				return listedChange(sm)
			}
		}
		if cursor = getStr(m, "nextCursor"); cursor == "" {
			break
		}
	}
	return time.Time{}, false
}

// listedChange reads changed's answer from one entry of a listing.
func listedChange(sm map[string]any) (at time.Time, exact bool) {
	if t, err := time.Parse(time.RFC3339, getStr(getMap(sm, "_meta"), "lastMessageAt")); err == nil {
		return t, true
	}
	t, _ := time.Parse(time.RFC3339, getStr(sm, "updatedAt"))
	return t, false
}

// OpenElsewhere implements backend.ElsewhereChecker for an agent that takes no
// lock: the session changed lately, and not by a turn of ours.
func (b *Backend) OpenElsewhere(ctx context.Context, workspaceDir, sessionID string) bool {
	if b.cfg.Elsewhere != nil {
		return b.cfg.Elsewhere(sessionID)
	}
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
	if kept := b.writes.At(sessionID); kept.After(ours) {
		ours = kept
	}
	at, exact := b.changed(ctx, workspaceDir, sessionID)
	if !exact && !ours.IsZero() {
		ours = ours.Add(timeSlack)
	}
	return !at.IsZero() && time.Since(at) < b.cfg.ElsewhereWindow && (ours.IsZero() || at.After(ours))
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
		len(st.queue) == 0 && len(st.pending) == 0 &&
		!(b.cfg.KeepShellSessions && st.usedShell) && time.Since(st.usedAt) >= b.cfg.IdleClose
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

// Changed implements backend.ChangeChecker.
func (b *Backend) Changed(ctx context.Context, workspaceDir, sessionID string, _ func(string, bool) bool) bool {
	st, ok := b.reg.get(sessionID)
	if !ok {
		return false
	}
	b.forgetIfChanged(ctx, workspaceDir, st)
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.reread && !st.busy
}

// forgetIfChanged drops the history held of an idle session that a terminal has
// added to since galopin last knew it whole, so that it is read again (goose
// takes no lock; a session Vibe was made to let go of is free too).
func (b *Backend) forgetIfChanged(ctx context.Context, workspaceDir string, st *sessionState) {
	b.infoMu.Lock()
	canLoad := b.agentCaps.loadSession
	b.infoMu.Unlock()
	idle := func() bool {
		return st.parentID == "" && !st.busy && !st.draining && !st.rewinding && !st.replaying &&
			len(st.queue) == 0 && len(st.pending) == 0
	}
	st.mu.Lock()
	skip := !canLoad || !idle()
	st.mu.Unlock()
	if skip {
		return
	}
	at, exact := b.changed(ctx, workspaceDir, st.id)
	st.mu.Lock()
	defer st.mu.Unlock()
	known := st.createdAt
	for _, t := range []time.Time{st.seenAt, st.closedAt} {
		if t.After(known) {
			known = t
		}
	}
	if !exact {
		known = known.Add(time.Second) // an agent's own writes just after ours
	}
	// One the agent holds is read again only where the time is a message's: Vibe
	// locks what it holds, so nothing else can have written to it.
	if !idle() || st.active && !exact || !at.After(known) {
		return
	}
	st.reread = true
	if !st.loaded && len(st.messages) == 0 {
		return
	}
	if st.active {
		// the agent may keep the servers a session it holds was given; and the
		// reload must leave the session on its mode and model (restoreChoices)
		st.active, st.agentHolds, st.closedAt = false, true, time.Now()
	}
	st.loaded, st.lateReplay = false, false
	st.messages, st.todos = nil, nil
	st.msgIndex, st.partIndex, st.partOwner = map[string]int{}, map[string]int{}, map[string]int{}
}

// restoreChoices puts a session the agent opened again back on the mode and
// model it had. Until it is, it is tried again.
func (b *Backend) restoreChoices(ctx context.Context, workspaceDir string, st *sessionState) error {
	st.mu.Lock()
	mode, model, closed, now := st.modeID, st.modelID, st.closedAt, st.openedOn
	active := st.active
	st.mu.Unlock()
	if closed.IsZero() || !active {
		return nil
	}
	if mode != "" && mode != now.modeID && !b.modeHidden(mode) {
		if _, err := b.SetMode(ctx, workspaceDir, st.id, mode); err != nil {
			return fmt.Errorf("putting it back on mode %s: %w", mode, err)
		}
	}
	if model != "" && model != now.modelID {
		if _, err := b.SetModel(ctx, workspaceDir, st.id, model); err != nil {
			return fmt.Errorf("putting it back on model %s: %w", model, err)
		}
	}
	st.mu.Lock()
	if st.closedAt.Equal(closed) {
		st.closedAt = time.Time{}
	}
	st.mu.Unlock()
	return nil
}

var (
	_ backend.ElsewhereChecker = (*Backend)(nil)
	_ backend.ChangeChecker    = (*Backend)(nil)
)
