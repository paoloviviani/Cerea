package policy

import (
	"errors"
	"io/fs"
	"os"
	"strings"
	"sync"

	"galopin/internal/fsutil"
)

// OwnModelsGate is Cerea's word on models outside Pystino
// (welcome.features.ownModels, ADR 0180). It can only take away what the
// pairing allows. The last word received is kept in a file, so that it holds
// before the link is up; no file means Cerea never said (an older Cerea), and
// the pairing's choice stands alone.
type OwnModelsGate struct {
	mu   sync.RWMutex
	path string
	// word is nil when Cerea never said.
	word *bool
}

// LoadOwnModelsGate reads the remembered word. An unreadable or garbled file
// reads "not allowed": it was only ever written after a word.
func LoadOwnModelsGate(path string) *OwnModelsGate {
	g := &OwnModelsGate{path: path}
	body, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return g
	}
	allowed := err == nil && strings.TrimSpace(string(body)) == "true"
	g.word = &allowed
	return g
}

// Off says Cerea does not allow models outside Pystino.
func (g *OwnModelsGate) Off() bool {
	if g == nil {
		return false
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.word != nil && !*g.word
}

// Known says Cerea has said one way or the other.
func (g *OwnModelsGate) Known() bool {
	if g == nil {
		return false
	}
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.word != nil
}

// Set takes in a welcome's word (nil: none) and says whether what is allowed
// changed. The word holds for this run even when it cannot be kept.
func (g *OwnModelsGate) Set(word *bool) (changed bool, err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	off := func(w *bool) bool { return w != nil && !*w }
	changed = off(g.word) != off(word)
	g.word = word
	if word == nil {
		if err = os.Remove(g.path); errors.Is(err, fs.ErrNotExist) {
			err = nil
		}
		return changed, err
	}
	body := "false\n"
	if *word {
		body = "true\n"
	}
	return changed, fsutil.WriteFileAtomic(g.path, []byte(body), 0o600)
}
