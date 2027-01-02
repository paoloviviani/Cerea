package acp

// session.setEffort over ACP: an agent with a thinking-level session option (ACP's
// category "thought_level"; Vibe calls it "thinking") takes the level through
// session/set_config_option, like the model and the mode.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"galopin/internal/backend"
	"galopin/internal/fsutil"
)

// SetEffort implements backend.EffortSetter: effort is a level the session's option
// offers, or "" for the model's default.
func (b *Backend) SetEffort(ctx context.Context, workspaceDir, sessionID, effort string) (backend.Session, error) {
	if !b.cfg.Efforts {
		return backend.Session{}, fmt.Errorf("acp: this agent has no thinking-effort option")
	}
	st, ok := b.reg.get(sessionID)
	if !ok {
		return backend.Session{}, unknownSession(sessionID)
	}
	if err := b.openIfClosed(ctx, workspaceDir, st); err != nil {
		return backend.Session{}, err
	}
	st.mu.Lock()
	if st.effortConfigID == "" {
		st.mu.Unlock()
		return backend.Session{}, fmt.Errorf("acp: this session has no thinking-effort option")
	}
	if offered := b.offeredEfforts(st); effort != "" && !slices.Contains(offered, effort) {
		st.mu.Unlock()
		return backend.Session{}, fmt.Errorf("acp: effort %q is not one of this model's levels %v", effort, offered)
	}
	prev := st.effort
	st.effort = effort
	st.mu.Unlock()
	if err := b.pushEffort(ctx, workspaceDir, st); err != nil {
		st.mu.Lock()
		st.effort = prev
		st.mu.Unlock()
		return backend.Session{}, err
	}
	st.mu.Lock()
	st.updatedAt = time.Now()
	sess := b.toSession(st)
	st.mu.Unlock()
	b.reg.efforts.set(sessionID, effort)
	b.emit(workspaceDir, sessionID, backend.Event{Kind: backend.EventSession, Session: &sess})
	return sess, nil
}

// effortTarget is the level the agent should be on: the person's choice when this
// model offers it, else the default. "" when there is nothing to set.
func (b *Backend) effortTarget(st *sessionState) string {
	st.mu.Lock()
	defer st.mu.Unlock()
	want := st.effort
	if want != "" && !slices.Contains(b.offeredEfforts(st), want) {
		// not offered now: the default. The choice is kept, because the model list can
		// be incomplete just after a start (dropEffort forgets it on a model change).
		want = ""
	}
	if want == "" {
		want = b.cfg.EffortDefault
		if b.cfg.ModelEffortDefault != nil {
			if d := b.cfg.ModelEffortDefault(st.modelID); d != "" {
				want = d
			}
		}
	}
	if want == "" || !slices.Contains(st.effortValues, want) {
		return ""
	}
	return want
}

// pushEffort sets the session's thinking level to its target if the agent is not on it.
func (b *Backend) pushEffort(ctx context.Context, workspaceDir string, st *sessionState) error {
	target := b.effortTarget(st)
	st.mu.Lock()
	id, now := st.effortConfigID, st.effortNow
	st.mu.Unlock()
	if target == "" || target == now {
		return nil
	}
	conn, err := b.currentConn()
	if err != nil {
		return err
	}
	callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
	defer cancel()
	raw, err := conn.call(callCtx, "session/set_config_option", map[string]any{"sessionId": st.id, "configId": id, "value": target})
	if err != nil {
		return fmt.Errorf("acp: session/set_config_option: %w", err)
	}
	b.applyConfigResult(workspaceDir, st, raw)
	return nil
}

// dropEffort forgets a chosen level the session's model, just changed, does not offer.
func (b *Backend) dropEffort(st *sessionState) {
	st.mu.Lock()
	drop := st.effort != "" && !slices.Contains(b.offeredEfforts(st), st.effort)
	if drop {
		st.effort = ""
	}
	st.mu.Unlock()
	if drop {
		b.reg.efforts.set(st.id, "")
	}
}

// effortStore is the chosen level of each session, in Config.EffortsPath. mu is a leaf
// lock: it is taken under reg.sessionMu, and nothing is locked inside it.
type effortStore struct {
	mu     sync.Mutex
	path   string
	levels map[string]string
	logf   func(string, ...any)
}

func loadEfforts(path string, logf func(string, ...any)) *effortStore {
	s := &effortStore{path: path, levels: map[string]string{}, logf: logf}
	if path == "" {
		return s
	}
	body, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(body, &s.levels)
	}
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			logf("acp: reading %s: %v", filepath.Base(path), err)
		}
		s.levels = map[string]string{}
	}
	if s.levels == nil { // a file holding "null"
		s.levels = map[string]string{}
	}
	return s
}

func (s *effortStore) get(id string) string {
	if s == nil { // a bare registry (tests)
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.levels[id]
}

// set records level for id ("" removes it). A failed write is logged: the running
// session keeps its level anyway.
func (s *effortStore) set(id, level string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.levels[id] == level {
		return
	}
	if level == "" {
		delete(s.levels, id)
	} else {
		s.levels[id] = level
	}
	if s.path == "" {
		return
	}
	body, err := json.Marshal(s.levels)
	if err == nil {
		err = fsutil.WriteFileAtomic(s.path, body, 0o600)
	}
	if err != nil {
		s.logf("acp: writing %s: %v", filepath.Base(s.path), err)
	}
}

// syncEffort puts a session that was just created, reopened or moved to another model
// on its level (best effort: a failure is logged, the session works on).
func (b *Backend) syncEffort(ctx context.Context, workspaceDir string, st *sessionState) {
	if !b.cfg.Efforts {
		return
	}
	if err := b.pushEffort(ctx, workspaceDir, st); err != nil {
		b.cfg.Logf("acp: setting the thinking level: %v", err)
	}
}

var _ backend.EffortSetter = (*Backend)(nil)

// offeredEfforts are the levels the session's model offers Cerea, galopin's own list
// (st.mu held): the agent's option lists every level it knows whatever the model (Vibe
// offers max and off for any), so it is not the authority. Without a list from the engine
// the agent's own levels stand.
func (b *Backend) offeredEfforts(st *sessionState) []string {
	if b.cfg.ModelEfforts != nil {
		return b.cfg.ModelEfforts()[st.modelID]
	}
	return st.effortValues
}
