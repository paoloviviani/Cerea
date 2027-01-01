package backend

// When galopin last wrote each session, kept across restarts for an agent that
// takes no lock: without it, its own turn of a minute ago reads as a terminal's.
// ACP agents and opencode both use it.

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"sync"
	"time"

	"galopin/internal/fsutil"
)

type write struct {
	At      time.Time `json:"at"`
	Running bool      `json:"running,omitempty"`
}

// Writes is that record. The zero value, not loaded, keeps nothing.
type Writes struct {
	mu   sync.Mutex
	m    map[string]write
	path string // "" keeps nothing
	keep time.Duration
	logf func(string, ...any)
}

// Load reads what the last process wrote. A turn it left running ended with it,
// so whatever the session holds by now is still ours.
func (w *Writes) Load(path string, keep time.Duration, logf func(string, ...any)) {
	w.path, w.keep, w.logf, w.m = path, keep, logf, map[string]write{}
	if path == "" {
		return
	}
	body, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(body, &w.m)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		logf("reading when sessions were last written: %v", err)
	}
	if w.m == nil {
		w.m = map[string]write{}
	}
	for id, e := range w.m {
		if e.Running {
			w.m[id] = write{At: time.Now()}
		}
	}
}

// Touch notes a write of a session now, and Turn one of a turn that starts or ends.
func (w *Writes) Touch(id string)         { w.note(id, nil) }
func (w *Writes) Turn(id string, on bool) { w.note(id, &on) }

func (w *Writes) note(id string, running *bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.path == "" {
		return
	}
	e := w.m[id]
	e.At = time.Now()
	if running != nil {
		e.Running = *running
	}
	w.m[id] = e
	// Older ones cannot matter: the window has passed.
	for id, e := range w.m {
		if !e.Running && time.Since(e.At) > w.keep {
			delete(w.m, id)
		}
	}
	body, err := json.Marshal(w.m)
	if err == nil {
		err = fsutil.WriteFileAtomic(w.path, body, 0o600)
	}
	if err != nil {
		w.logf("keeping when sessions were last written: %v", err)
	}
}

// Close ends the keeping: a turn that ends while its agent is stopped must not
// write over the record the next one has read.
func (w *Writes) Close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.path = ""
}

// At is when the session was last written, zero when nothing is held.
func (w *Writes) At(id string) time.Time {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.m[id].At
}
