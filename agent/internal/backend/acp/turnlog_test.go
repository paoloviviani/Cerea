package acp

import (
	"path/filepath"
	"testing"
	"time"
)

func TestWhoseTurnWasCutShort(t *testing.T) {
	path := filepath.Join(t.TempDir(), "x.turns")
	now := time.Now().Unix()
	var l turnLog
	l.load(path, t.Logf)
	l.started("ours", t.Logf)
	l.started("done", t.Logf)
	l.ended("done", t.Logf)
	l.close()
	l.ended("ours", t.Logf) // ends while its agent is stopped
	var again turnLog       // after a restart
	again.load(path, t.Logf)
	for name, c := range map[string]struct {
		id          string
		began, last int64
		want        bool
	}{
		"ours":                               {"ours", now, now, true},
		"a terminal's, later in our session": {"ours", now + 300, now + 300, false},
		"a terminal's, after ours ended":     {"done", now, now, false},
		"a terminal's":                       {"theirs", now + 1, now + 1, false},
		"before the log, quiet":              {"old", now - 9000, now - 8000, true},
		"before the log, just written to":    {"old", now - 9000, now - 5, false},
	} {
		if got := again.ran(c.id, c.began, c.last, 2*time.Minute); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}
