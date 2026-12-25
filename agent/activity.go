package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// activityFileName is touched while someone is using this machine: a prompt, a command, a running
// turn. A hosted environment's sandbox manager reads its mtime to decide when the environment has
// been idle long enough to stop (ADR 0130). Reads that only list or fetch state do not count: a
// browser tab left open on /code must not keep an environment running.
const activityFileName = "activity"

type activityTouch struct {
	mu   sync.Mutex
	path string
	last time.Time
	now  func() time.Time
	// beat runs only while a background command does (keepAlive).
	beat  *time.Timer
	alive func() bool
}

// activityBeat is how often a running background command counts as use.
const activityBeat = 45 * time.Second

func newActivityTouch(stateDir string) *activityTouch {
	return &activityTouch{path: filepath.Join(stateDir, activityFileName), now: time.Now}
}

// touch updates the file at most once every 20 seconds.
func (a *activityTouch) touch() {
	if a == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	t := a.now()
	if !a.last.IsZero() && t.Sub(a.last) < 20*time.Second {
		return
	}
	a.last = t
	if err := os.WriteFile(a.path, nil, 0o600); err == nil {
		_ = os.Chtimes(a.path, t, t)
	}
}

// keepAlive touches the file while alive says so: an agent waiting on its
// command sends no events, and must not be stopped as idle. No timer is left
// once alive says no.
func (a *activityTouch) keepAlive(alive func() bool) {
	if a == nil || !alive() {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.alive = alive
	if a.beat == nil {
		a.beat = time.AfterFunc(activityBeat, a.tick)
	}
}

func (a *activityTouch) tick() {
	a.mu.Lock()
	alive := a.alive
	a.mu.Unlock()
	on := alive != nil && alive()
	if on {
		a.touch()
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	// a command may have started since alive() answered
	if !on && !alive() {
		a.beat = nil
		return
	}
	a.beat = time.AfterFunc(activityBeat, a.tick)
}

// opIsActivity is true for the ops that act on the machine, false for the ones that only look.
func opIsActivity(op string) bool {
	switch {
	case strings.HasSuffix(op, ".list"), strings.HasSuffix(op, ".get"), strings.HasSuffix(op, ".stat"),
		strings.HasSuffix(op, ".status"), strings.HasSuffix(op, ".read"), strings.HasSuffix(op, ".suggest"),
		// asked again every few minutes by the app's event feed
		strings.HasSuffix(op, ".pending"),
		strings.HasPrefix(op, "machine."), strings.HasPrefix(op, "mcp.") && !strings.HasSuffix(op, ".login"):
		return false
	}
	return true
}
