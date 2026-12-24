package files

// files.watch / files.unwatch (PROTOCOL.md §9.3, §9.5, ADR 0135): leased
// directory watches over fsnotify. One fsnotify watcher is shared by every
// lease and exists only while a lease does; nothing ticks: a lease's expiry
// and the 200 ms debounce are timers that exist only while armed.

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
)

// Watch limits (PROTOCOL.md §9.3, §9.5).
const (
	MaxWatchPaths  = 64
	MaxWatchLeases = 16  // across the machine
	MaxWatchedDirs = 256 // across the machine
	WatchTTL       = 60 * time.Second
	WatchDebounce  = 200 * time.Millisecond
	MaxNoticePaths = 256
)

// WatchEmit delivers one debounced files.changed notice for a workspace.
type WatchEmit func(workspaceID string, paths []string, overflow bool)

// WatchResult is files.watch's answer.
type WatchResult struct {
	WatchID    string `json:"watchId"`
	TTLSeconds int    `json:"ttlSeconds"`
}

type watchedDir struct {
	workspaceID string
	root        string // workspace root (OS path)
	rel         string // workspace-relative directory
}

type lease struct {
	workspaceID string
	dirs        map[string]bool // absolute OS dirs
	timer       *time.Timer
}

type pending struct {
	paths    map[string]bool
	overflow bool
	timer    *time.Timer
}

// Watcher owns the leases. The zero value is not usable: use NewWatcher.
type Watcher struct {
	emit WatchEmit
	svc  *Service
	ttl  time.Duration
	deb  time.Duration

	mu      sync.Mutex
	fw      *fsnotify.Watcher
	leases  map[string]*lease
	dirs    map[string]watchedDir // absolute dir -> owner info
	refs    map[string]int        // absolute dir -> leases watching it
	pend    map[string]*pending   // workspace -> events waiting for the debounce
	closing bool
}

// NewWatcher builds a Watcher whose notices go to emit; svc supplies the
// deny list.
func NewWatcher(svc *Service, emit WatchEmit) *Watcher {
	return &Watcher{svc: svc, emit: emit, ttl: WatchTTL, deb: WatchDebounce,
		leases: map[string]*lease{}, dirs: map[string]watchedDir{}, refs: map[string]int{}, pend: map[string]*pending{}}
}

func newWatchID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return "w_" + hex.EncodeToString(b)
}

// resolveWatchDir turns a workspace-relative path into the directory to
// watch: a file is watched through its folder. Every component on the way
// must be a real folder (a symlink is refused, so the OS path cannot lead
// out of the workspace), and neither .git nor a deny-listed folder can be
// watched.
func (s *Service) resolveWatchDir(root, rel string) (string, error) {
	rel, err := CleanRel(rel)
	if err != nil {
		return "", err
	}
	r, err := openRoot(root)
	if err != nil {
		return "", err
	}
	defer r.Close()
	if rel != "." {
		if isGitDir(rel) || s.Redacted(rel) {
			return "", fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
		}
		segs := strings.Split(rel, "/")
		for i := range segs {
			p := strings.Join(segs[:i+1], "/")
			info, err := r.Lstat(p)
			if err != nil {
				return "", mapFSErr(err)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return "", fmt.Errorf("%w: a symlink cannot be watched", ErrInvalid)
			}
			if !info.IsDir() {
				if i != len(segs)-1 {
					return "", fmt.Errorf("%w: not a folder", ErrInvalid)
				}
				rel = path.Dir(rel) // a file: watch its folder
			}
		}
	}
	if rel != "." && s.deniedPath(rel, map[string]bool{}) {
		return "", fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	return rel, nil
}

// Watch starts a lease on the folders of paths (at most MaxWatchPaths), or,
// given the id of a live lease, replaces its folders and renews it. An id
// that expired starts a new lease: the answer carries the id to use.
func (w *Watcher) Watch(workspaceID, root, id string, paths []string) (WatchResult, error) {
	if len(paths) == 0 || len(paths) > MaxWatchPaths {
		return WatchResult{}, fmt.Errorf("%w: watch 1 to %d paths", ErrInvalid, MaxWatchPaths)
	}
	var want []string
	seen := map[string]bool{}
	for _, p := range paths {
		rel, err := w.svc.resolveWatchDir(root, p)
		if err != nil {
			return WatchResult{}, err
		}
		abs := filepath.Join(root, filepath.FromSlash(rel))
		if !seen[abs] {
			seen[abs] = true
			want = append(want, abs)
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closing {
		return WatchResult{}, fmt.Errorf("%w: shutting down", ErrNotFound)
	}
	l := w.leases[id]
	if l != nil && l.workspaceID != workspaceID {
		l = nil
	}
	if l == nil {
		if len(w.leases) >= MaxWatchLeases {
			return WatchResult{}, fmt.Errorf("%w: too many watches on this machine", ErrTooLarge)
		}
		id = newWatchID()
		l = &lease{workspaceID: workspaceID, dirs: map[string]bool{}}
		w.leases[id] = l
	}
	if w.fw == nil {
		fw, err := fsnotify.NewWatcher()
		if err != nil {
			delete(w.leases, id)
			return WatchResult{}, fmt.Errorf("%w: cannot watch files here: %v", ErrInvalid, err)
		}
		w.fw = fw
		go w.loop(fw)
	}
	// Add the new folders first, then release the ones no longer wanted.
	add := []string{}
	for _, abs := range want {
		if !l.dirs[abs] {
			add = append(add, abs)
		}
	}
	for _, abs := range add {
		if w.refs[abs] == 0 {
			if len(w.dirs) >= MaxWatchedDirs {
				w.releaseLocked(l, add)
				return WatchResult{}, fmt.Errorf("%w: too many folders watched on this machine", ErrTooLarge)
			}
			if err := w.fw.Add(abs); err != nil {
				w.releaseLocked(l, add)
				if errors.Is(err, os.ErrNotExist) {
					return WatchResult{}, fmt.Errorf("%w: no such folder", ErrNotFound)
				}
				return WatchResult{}, fmt.Errorf("%w: cannot watch %s: %v", ErrInvalid, filepath.Base(abs), err)
			}
			rel, _ := filepath.Rel(root, abs)
			w.dirs[abs] = watchedDir{workspaceID: workspaceID, root: root, rel: filepath.ToSlash(rel)}
		}
		w.refs[abs]++
		l.dirs[abs] = true
	}
	for abs := range l.dirs {
		if !seen[abs] {
			w.dropDirLocked(abs)
			delete(l.dirs, abs)
		}
	}
	if l.timer != nil {
		l.timer.Stop()
	}
	leaseID := id
	l.timer = time.AfterFunc(w.ttl, func() { w.Unwatch(leaseID) })
	return WatchResult{WatchID: id, TTLSeconds: int(w.ttl / time.Second)}, nil
}

// releaseLocked undoes a half-done Watch: the folders it just added.
func (w *Watcher) releaseLocked(l *lease, added []string) {
	for _, abs := range added {
		if l.dirs[abs] {
			w.dropDirLocked(abs)
			delete(l.dirs, abs)
		}
	}
}

func (w *Watcher) dropDirLocked(abs string) {
	w.refs[abs]--
	if w.refs[abs] > 0 {
		return
	}
	delete(w.refs, abs)
	delete(w.dirs, abs)
	if w.fw != nil {
		_ = w.fw.Remove(abs)
	}
}

// Unwatch ends a lease. Unknown ids are ignored.
func (w *Watcher) Unwatch(id string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.endLocked(id)
}

func (w *Watcher) endLocked(id string) {
	l := w.leases[id]
	if l == nil {
		return
	}
	if l.timer != nil {
		l.timer.Stop()
	}
	for abs := range l.dirs {
		w.dropDirLocked(abs)
	}
	delete(w.leases, id)
	if len(w.leases) == 0 {
		w.stopLocked()
	}
}

// stopLocked closes the fsnotify watcher (and with it its goroutine) and
// forgets pending events: nothing is left running while no lease is live.
func (w *Watcher) stopLocked() {
	if w.fw != nil {
		_ = w.fw.Close()
		w.fw = nil
	}
	for ws, p := range w.pend {
		if p.timer != nil {
			p.timer.Stop()
		}
		delete(w.pend, ws)
	}
}

// DropAll ends every lease: the link ended, or galopin is stopping.
func (w *Watcher) DropAll() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for id := range w.leases {
		w.endLocked(id)
	}
	w.stopLocked()
}

// Leases and Dirs report what is live (tests, and a quick look in logs).
func (w *Watcher) Leases() int { w.mu.Lock(); defer w.mu.Unlock(); return len(w.leases) }
func (w *Watcher) Dirs() int   { w.mu.Lock(); defer w.mu.Unlock(); return len(w.dirs) }

func (w *Watcher) loop(fw *fsnotify.Watcher) {
	for {
		select {
		case ev, ok := <-fw.Events:
			if !ok {
				return
			}
			w.event(fw, ev)
		case err, ok := <-fw.Errors:
			if !ok {
				return
			}
			if errors.Is(err, fsnotify.ErrEventOverflow) {
				w.overflowAll(fw)
			}
		}
	}
}

func (w *Watcher) event(fw *fsnotify.Watcher, ev fsnotify.Event) {
	if ev.Op == fsnotify.Chmod {
		return // permission or timestamp touches are not content changes
	}
	if ownTemp.MatchString(filepath.Base(ev.Name)) {
		return // a save or an upload under way: its file is announced when placed
	}
	dir := filepath.Dir(ev.Name)
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.fw != fw {
		return // a stale watcher, closed since
	}
	d, ok := w.dirs[dir]
	if !ok {
		return
	}
	rel := filepath.ToSlash(filepath.Base(ev.Name))
	if d.rel != "." {
		rel = d.rel + "/" + rel
	}
	if isGitDir(rel) || w.denied(d.root, rel) {
		return // a hidden file's name is not announced either
	}
	w.queueLocked(d.workspaceID, rel, false)
}

// denied uses the deny list of the Service that created the lease, which is
// the machine's: a Watcher is built next to exactly one Service.
func (w *Watcher) denied(root, rel string) bool {
	if w.svc == nil {
		return false
	}
	return w.svc.deniedPath(rel, map[string]bool{})
}

func (w *Watcher) overflowAll(fw *fsnotify.Watcher) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.fw != fw {
		return
	}
	seen := map[string]bool{}
	for _, d := range w.dirs {
		if !seen[d.workspaceID] {
			seen[d.workspaceID] = true
			w.queueLocked(d.workspaceID, "", true)
		}
	}
}

func (w *Watcher) queueLocked(ws, rel string, overflow bool) {
	p := w.pend[ws]
	if p == nil {
		p = &pending{paths: map[string]bool{}}
		w.pend[ws] = p
		p.timer = time.AfterFunc(w.deb, func() { w.flush(ws) })
	}
	if overflow {
		p.overflow = true
	} else if len(p.paths) >= MaxNoticePaths {
		p.overflow = true
	} else {
		p.paths[rel] = true
	}
}

func (w *Watcher) flush(ws string) {
	w.mu.Lock()
	p := w.pend[ws]
	delete(w.pend, ws)
	w.mu.Unlock()
	if p == nil {
		return
	}
	paths := make([]string, 0, len(p.paths))
	for rel := range p.paths {
		paths = append(paths, rel)
	}
	sort.Strings(paths)
	if w.emit != nil {
		w.emit(ws, paths, p.overflow)
	}
}
