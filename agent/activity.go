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
}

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
