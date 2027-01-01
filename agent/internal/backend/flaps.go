package backend

import (
	"sync"
	"time"
)

const (
	// A process that stayed up this long is well again, and how many exits short
	// of it make one that keeps dying.
	FlapSettle = time.Minute
	flapExits  = 3
)

// Flaps follows a supervised process, to tell one restarting once from one that
// keeps dying.
type Flaps struct {
	mu    sync.Mutex
	since time.Time // the current run's start, zero between runs
	exits int
}

// Started records a run's start.
func (f *Flaps) Started(now time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.since = now
}

// Exited records that the run ended without being asked to.
func (f *Flaps) Exited(now time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.since.IsZero() && now.Sub(f.since) >= FlapSettle {
		f.exits = 0
	}
	f.exits++
	f.since = time.Time{}
}

// Unstable says the process has died again and again, and has not since stayed
// up long enough.
func (f *Flaps) Unstable(now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.exits >= flapExits && (f.since.IsZero() || now.Sub(f.since) < FlapSettle)
}
