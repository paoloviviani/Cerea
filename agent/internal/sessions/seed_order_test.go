package sessions

import (
	"slices"
	"testing"

	"galopin/internal/backend"
)

// A transcript read after live messages puts each message where the store has
// it: history first, what another program added between live ones there, and a
// live message the store lacks after the live one before it.
func TestSeedKeepsTheStoredOrder(t *testing.T) {
	for name, c := range map[string]struct{ live, stored, want []string }{
		"history first":        {[]string{"c", "d"}, []string{"a", "b", "c", "d"}, []string{"a", "b", "c", "d"}},
		"between live ones":    {[]string{"a", "d"}, []string{"a", "b", "c", "d"}, []string{"a", "b", "c", "d"}},
		"live ones not stored": {[]string{"b", "x", "d", "y"}, []string{"a", "b", "c", "d"}, []string{"a", "b", "c", "x", "d", "y"}},
		"nothing stored":       {[]string{"a", "b"}, nil, []string{"a", "b"}},
		"nothing live":         {nil, []string{"a", "b"}, []string{"a", "b"}},
	} {
		t.Run(name, func(t *testing.T) {
			st := &sessionState{messages: map[string]*backend.Message{}, parts: map[string]map[string]*backend.Part{}, partOrder: map[string][]string{}}
			for _, id := range c.live {
				st.messages[id] = &backend.Message{ID: id}
				st.messageOrder = append(st.messageOrder, id)
			}
			var tr backend.Transcript
			for _, id := range c.stored {
				tr.Messages = append(tr.Messages, backend.TranscriptEntry{Message: backend.Message{ID: id}})
			}
			mergeSeedLocked(st, tr)
			if !slices.Equal(st.messageOrder, c.want) {
				t.Errorf("order %q, want %q", st.messageOrder, c.want)
			}
		})
	}
}
