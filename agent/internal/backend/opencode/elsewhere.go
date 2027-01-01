package opencode

import (
	"context"
	"net/http"
	"net/url"
	"time"

	"galopin/internal/backend"
)

// elsewhereRecent bounds how long a turn that never ended counts as running: one
// whose server died leaves its session busy for good.
const elsewhereRecent = 10 * time.Minute

// OpenElsewhere implements backend.ElsewhereChecker: the database says a turn is
// running in the session (busy after idle, written to lately), this server is not
// the one running it and it is not one of ours that a restart cut short.
func (b *Backend) OpenElsewhere(ctx context.Context, _, sessionID string) bool {
	var s map[string]any
	if b.doData(ctx, http.MethodGet, "/api/session/"+url.PathEscape(sessionID), nil, &s) != nil {
		return false // the send says what is wrong
	}
	t := getMap(s, "time")
	busy := getFloat(t, "busy")
	if busy <= getFloat(t, "idle") || time.Since(millisToTime(max(busy, getFloat(t, "updated")))) > elsewhereRecent {
		return false
	}
	// Our own turn, left busy by a server that ended under it.
	if ours := b.turns.At(sessionID); !ours.IsZero() && !millisToTime(busy).After(ours) {
		return false
	}
	var active map[string]any
	if b.doData(ctx, http.MethodGet, "/api/session/active", nil, &active) != nil {
		return false
	}
	_, ours := active[sessionID]
	return !ours
}

var (
	_ backend.ElsewhereChecker = (*Backend)(nil)
	_ backend.ChangeChecker    = (*Backend)(nil)
)

// Changed implements backend.ChangeChecker: another server of the shared
// database writes no event here, so the newest answer it holds is looked for.
func (b *Backend) Changed(ctx context.Context, workspaceDir, sessionID string, held func(string, bool) bool) bool {
	if b.revertPoint(ctx, sessionID) != "" {
		return false // the newest stored answers are the ones rolled back
	}
	msgs, _, err := b.messagesPage(ctx, sessionID, "desc", "", 10)
	if err != nil {
		return false
	}
	for _, m := range asMaps(msgs) {
		if getStr(m, "type") == "assistant" {
			done := messageFromMap(m).CompletedAt != nil
			// One that never ended is read again only while it is being written:
			// cut short, it would be read again for ever.
			return !held(getStr(m, "id"), done) || !done && b.OpenElsewhere(ctx, workspaceDir, sessionID)
		}
	}
	return false
}

// noteTurn records the turns this server runs, across restarts of galopin. An end
// says nothing of a session no turn of ours was noted in.
func (b *Backend) noteTurn(sessionID string, running bool) {
	if running || !b.turns.At(sessionID).IsZero() {
		b.turns.Turn(sessionID, running)
	}
}
