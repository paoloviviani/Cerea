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
// running in the session (busy after idle, written to lately) and this server is
// not the one running it.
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
	var active map[string]any
	if b.doData(ctx, http.MethodGet, "/api/session/active", nil, &active) != nil {
		return false
	}
	_, ours := active[sessionID]
	return !ours
}

var _ backend.ElsewhereChecker = (*Backend)(nil)
