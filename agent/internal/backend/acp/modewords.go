package acp

// "plan" and "build" are Cerea's words and opencode's agents. An engine behind ACP
// has modes of its own (Vibe: ask; goose: approve, chat), which may include neither.
// Such a word is then never sent to the engine: the machine puts it in the
// permission mode (backend.OwnModes).

import (
	"context"
	"slices"

	"galopin/internal/backend"
)

var _ backend.OwnModes = (*Backend)(nil)

func isModeWord(id string) bool { return id == "plan" || id == "build" }

func hasMode(modes []backend.Mode, id string) bool {
	return slices.ContainsFunc(modes, func(m backend.Mode) bool { return m.ID == id })
}

// LacksMode implements backend.OwnModes. A session not opened since galopin
// started, with no other to tell the engine's modes, is opened first.
func (b *Backend) LacksMode(ctx context.Context, workspaceDir, sessionID, modeID string) (bool, error) {
	st, ok := b.reg.get(sessionID)
	if !ok {
		return false, unknownSession(sessionID)
	}
	st.mu.Lock()
	closed := !st.active && !st.busy
	st.mu.Unlock()
	if closed && len(b.reg.getCaps(workspaceDir).modes) == 0 {
		if err := b.openSession(ctx, workspaceDir, st, false); err != nil {
			return false, err
		}
	}
	return !hasMode(b.reg.getCaps(workspaceDir).modes, modeID), nil
}

// SafeMode implements backend.OwnModes.
func (b *Backend) SafeMode() string { return b.cfg.ForceMode }

// Restricts implements backend.OwnModes.
func (b *Backend) Restricts(mode string) bool {
	return mode != "" && mode != "build" && mode != b.cfg.ForceMode && !slices.Contains(b.cfg.FreeModes, mode)
}
