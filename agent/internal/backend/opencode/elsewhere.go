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

// unendedKept bounds how long an answer with no end is looked at again for one.
const unendedKept = 24 * time.Hour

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
// database writes no event here, so the answers it holds are looked for. Not only
// the newest: a turn elsewhere can start and end during a longer one of ours. The
// look goes back to shortly before the last one that found nothing missing, or
// before this backend was made, as what is held was read from the store since.
func (b *Backend) Changed(ctx context.Context, workspaceDir, sessionID string, held func(string, bool) bool) bool {
	if b.revertPoint(ctx, sessionID) != "" {
		return false // the newest stored answers are the ones rolled back
	}
	now := time.Now()
	looked := now
	b.mu.Lock()
	since, ok := b.checked[sessionID]
	b.mu.Unlock()
	if !ok {
		since = b.made
	}
	since = since.Add(-elsewhereRecent)
	unended, cursor := false, ""
	for page, limit := 0, 10; page < 1000; page, limit = page+1, messagePageLimit {
		msgs, next, err := b.messagesPage(ctx, sessionID, "desc", cursor, limit)
		if err != nil {
			return false
		}
		older := false
		for _, m := range asMaps(msgs) {
			msg := messageFromMap(m)
			older = older || getFloat(getMap(m, "time"), "created") > 0 && msg.CreatedAt.Before(since)
			if getStr(m, "type") != "assistant" {
				continue
			}
			if !held(msg.ID, msg.CompletedAt != nil) {
				return true
			}
			if msg.CompletedAt == nil {
				unended = true
				if msg.CreatedAt.Before(looked) && now.Sub(msg.CreatedAt) < unendedKept {
					looked = msg.CreatedAt // the next look reaches it, for its end
				}
			}
		}
		if older || next == "" || len(msgs) == 0 {
			break
		}
		cursor = next
	}
	// One that never ended is read again only while it is being written: cut
	// short, it would be read again for ever.
	if unended && b.OpenElsewhere(ctx, workspaceDir, sessionID) {
		return true
	}
	b.mu.Lock()
	if b.checked == nil {
		b.checked = map[string]time.Time{}
	}
	b.checked[sessionID] = looked
	b.mu.Unlock()
	return false
}

// noteTurn records the turns this server runs, across restarts of galopin. An end
// says nothing of a session no turn of ours was noted in.
func (b *Backend) noteTurn(sessionID string, running bool) {
	if running || !b.turns.At(sessionID).IsZero() {
		b.turns.Turn(sessionID, running)
	}
}
