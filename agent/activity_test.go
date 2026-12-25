package main

import (
	"os"
	"testing"
	"time"
)

// A running background command keeps the activity file fresh, and no timer
// stays once none runs.
func TestActivityBeatsOnlyWhileACommandRuns(t *testing.T) {
	a := newActivityTouch(t.TempDir())
	now := time.Now().Add(-time.Hour)
	a.now = func() time.Time { return now }
	on := false
	alive := func() bool { return on }
	a.keepAlive(alive)
	if a.beat != nil {
		t.Fatal("a timer with nothing running")
	}
	on = true
	a.keepAlive(alive)
	if a.beat == nil {
		t.Fatal("no timer while a command runs")
	}
	a.beat.Stop()
	now = now.Add(time.Minute)
	a.tick()
	st, err := os.Stat(a.path)
	if err != nil || !st.ModTime().Equal(now) && st.ModTime().Unix() != now.Unix() {
		t.Fatalf("activity file not touched: %v %v", st, err)
	}
	a.beat.Stop()
	on = false
	a.tick()
	if a.beat != nil {
		t.Error("the timer outlived the command")
	}
	if activityBeat > time.Minute || activityBeat < 5*time.Second {
		t.Errorf("activityBeat = %v", activityBeat)
	}
}
