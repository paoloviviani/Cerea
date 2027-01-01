package backend

import (
	"path/filepath"
	"testing"
	"time"
)

func TestAStoppedAgentsWritesEnd(t *testing.T) {
	path := filepath.Join(t.TempDir(), "x.wrote")
	var old, next Writes
	old.Load(path, time.Hour, t.Logf)
	old.Turn("a", true)
	old.Close()
	next.Load(path, time.Hour, t.Logf) // its agent, started again
	next.Touch("b")
	old.Turn("a", false) // the old one's turn ends late
	var again Writes
	again.Load(path, time.Hour, t.Logf)
	if again.At("a").IsZero() || again.At("b").IsZero() {
		t.Error("the stopped agent wrote over the record of the one that followed")
	}
}
