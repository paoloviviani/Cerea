package backend

import (
	"testing"
	"time"
)

func TestFlaps(t *testing.T) {
	var f Flaps
	now := time.Now()
	step := func(d time.Duration) time.Time { now = now.Add(d); return now }
	for i := range 3 {
		if f.Unstable(now) {
			t.Fatalf("unstable after %d exits", i)
		}
		f.Started(step(time.Second))
		f.Exited(step(time.Second))
	}
	if !f.Unstable(now) {
		t.Error("three quick exits are not enough")
	}
	f.Started(step(time.Second))
	if !f.Unstable(now) {
		t.Error("a new start is not yet a recovery")
	}
	if f.Unstable(step(FlapSettle)) {
		t.Error("still unstable after staying up")
	}
	f.Exited(step(time.Second))
	if f.Unstable(now) {
		t.Error("one exit after a good run")
	}
}
