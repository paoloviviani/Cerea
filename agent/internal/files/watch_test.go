package files

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type sink struct {
	mu sync.Mutex
	ch chan notice
}
type notice struct {
	ws       string
	paths    []string
	overflow bool
}

func newSink() *sink { return &sink{ch: make(chan notice, 64)} }
func (s *sink) emit(ws string, paths []string, overflow bool) {
	s.ch <- notice{ws, paths, overflow}
}
func (s *sink) next(t *testing.T) notice {
	t.Helper()
	return s.nextWithin(t, 3*time.Second)
}
func (s *sink) nextWithin(t *testing.T, d time.Duration) notice {
	t.Helper()
	select {
	case n := <-s.ch:
		return n
	case <-time.After(d):
		t.Fatal("no files.changed notice")
		return notice{}
	}
}
func (s *sink) none(t *testing.T, d time.Duration) {
	t.Helper()
	select {
	case n := <-s.ch:
		t.Fatalf("unexpected notice %+v", n)
	case <-time.After(d):
	}
}

// collect reads notices until every path in want has been announced (the
// debounce window can end between two writes on a slow disk, so one burst may
// arrive as two notices), and fails on a path that must never appear.
func (s *sink) collect(t *testing.T, want []string, never ...string) []notice {
	t.Helper()
	seen := map[string]bool{}
	var got []notice
	for {
		done := true
		for _, p := range want {
			if !seen[p] {
				done = false
			}
		}
		if done {
			return got
		}
		n := s.next(t)
		got = append(got, n)
		for _, p := range n.paths {
			seen[p] = true
			for _, bad := range never {
				if p == bad {
					t.Fatalf("announced %q: %+v", p, n)
				}
			}
		}
	}
}

func TestWatchNamesChangedPathsAndNeverADeniedOne(t *testing.T) {
	root := t.TempDir()
	write(t, root, "src/a.txt", "1")
	sk := newSink()
	w := NewWatcher(New([]string{"*.key"}), sk.emit)
	defer w.DropAll()
	res, err := w.Watch("ws1", root, "", []string{"src"})
	if err != nil || res.TTLSeconds != 60 || res.WatchID == "" {
		t.Fatalf("watch = %+v, %v", res, err)
	}
	write(t, root, "src/a.txt", "2")
	write(t, root, "src/b.txt", "x")
	write(t, root, "src/token.key", "denied") // never announced
	write(t, root, "elsewhere/c.txt", "x")    // not watched
	for _, n := range sk.collect(t, []string{"src/a.txt", "src/b.txt"}, "src/token.key", "elsewhere/c.txt") {
		if n.ws != "ws1" || n.overflow {
			t.Errorf("notice = %+v", n)
		}
	}
}

func TestWatchDebouncesABurstIntoOneNotice(t *testing.T) {
	root := t.TempDir()
	write(t, root, "src/a.txt", "1")
	sk := newSink()
	w := NewWatcher(New(nil), sk.emit)
	// The window is fixed from the first event, so a burst that outlasts it is two notices by design.
	// 3 s is far longer than 21 small writes even on a loaded runner (1 s was not: CI split it once).
	w.deb = 3 * time.Second
	defer w.DropAll()
	if _, err := w.Watch("ws1", root, "", []string{"src"}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 20; i++ {
		write(t, root, "src/a.txt", string(rune('a'+i)))
	}
	write(t, root, "src/b.txt", "x")
	n := sk.nextWithin(t, w.deb+3*time.Second)
	if n.overflow || !reflect.DeepEqual(n.paths, []string{"src/a.txt", "src/b.txt"}) {
		t.Fatalf("notice = %+v", n)
	}
	sk.none(t, w.deb+500*time.Millisecond) // the burst was one notice, not twenty-one
}

func TestWatchAFileWatchesItsFolderAndRootIsDot(t *testing.T) {
	root := t.TempDir()
	write(t, root, "d/f.txt", "1")
	sk := newSink()
	w := NewWatcher(New(nil), sk.emit)
	defer w.DropAll()
	if _, err := w.Watch("ws1", root, "", []string{"d/f.txt", ".", "d"}); err != nil {
		t.Fatal(err)
	}
	if w.Dirs() != 2 {
		t.Errorf("dirs = %d, want 2 (d and the root, deduped)", w.Dirs())
	}
	write(t, root, "top.txt", "x")
	if n := sk.next(t); !reflect.DeepEqual(n.paths, []string{"top.txt"}) {
		t.Fatalf("notice = %+v", n)
	}
}

func TestWatchOverflowPast256Paths(t *testing.T) {
	root := t.TempDir()
	sk := newSink()
	w := NewWatcher(New(nil), sk.emit)
	defer w.DropAll()
	if _, err := w.Watch("ws1", root, "", []string{"."}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < MaxNoticePaths+40; i++ {
		write(t, root, "f"+string(rune('A'+i/26))+string(rune('a'+i%26))+".txt", "x")
	}
	n := sk.next(t)
	if !n.overflow || len(n.paths) > MaxNoticePaths {
		t.Fatalf("overflow=%v paths=%d", n.overflow, len(n.paths))
	}
}

func TestWatchRefusals(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "ws")
	write(t, root, "ok/f.txt", "x")
	write(t, root, "secrets/s.txt", "x")
	write(t, root, ".git/HEAD", "x")
	write(t, base, "outside/x.txt", "x")
	if err := os.Symlink(filepath.Join(base, "outside"), filepath.Join(root, "lnk")); err != nil {
		t.Fatal(err)
	}
	w := NewWatcher(New([]string{"secrets"}), newSink().emit)
	defer w.DropAll()
	for path, want := range map[string]error{
		"../outside":    ErrInvalid,
		"/etc":          ErrInvalid,
		"lnk":           ErrInvalid,
		"lnk/x.txt":     ErrInvalid,
		"secrets":       ErrForbidden,
		"secrets/s.txt": ErrForbidden,
		".git":          ErrForbidden,
		"missing":       ErrNotFound,
	} {
		if _, err := w.Watch("ws1", root, "", []string{path}); !errors.Is(err, want) {
			t.Errorf("%q: err = %v, want %v", path, err, want)
		}
	}
	if _, err := w.Watch("ws1", root, "", nil); !errors.Is(err, ErrInvalid) {
		t.Errorf("no paths: %v", err)
	}
	many := make([]string, MaxWatchPaths+1)
	for i := range many {
		many[i] = "ok"
	}
	if _, err := w.Watch("ws1", root, "", many); !errors.Is(err, ErrInvalid) {
		t.Errorf("65 paths: %v", err)
	}
	if w.Leases() != 0 || w.Dirs() != 0 {
		t.Errorf("a refused watch left leases=%d dirs=%d", w.Leases(), w.Dirs())
	}
}

func TestWatchRenewReplacesPathsAndUnwatchCleansUp(t *testing.T) {
	root := t.TempDir()
	write(t, root, "a/x", "1")
	write(t, root, "b/x", "1")
	sk := newSink()
	w := NewWatcher(New(nil), sk.emit)
	r1, err := w.Watch("ws1", root, "", []string{"a"})
	if err != nil {
		t.Fatal(err)
	}
	r2, err := w.Watch("ws1", root, r1.WatchID, []string{"b"})
	if err != nil || r2.WatchID != r1.WatchID || w.Leases() != 1 || w.Dirs() != 1 {
		t.Fatalf("renew = %+v %v leases=%d dirs=%d", r2, err, w.Leases(), w.Dirs())
	}
	write(t, root, "a/x", "2") // no longer watched
	sk.none(t, 400*time.Millisecond)
	write(t, root, "b/x", "2")
	if n := sk.next(t); !reflect.DeepEqual(n.paths, []string{"b/x"}) {
		t.Fatalf("notice = %+v", n)
	}
	w.Unwatch(r1.WatchID)
	w.Unwatch("w_unknown") // ignored
	if w.Leases() != 0 || w.Dirs() != 0 {
		t.Fatalf("after unwatch: leases=%d dirs=%d", w.Leases(), w.Dirs())
	}
	write(t, root, "b/x", "3")
	sk.none(t, 400*time.Millisecond)
}

func TestWatchLeaseExpiresAndRenewalKeepsItAlive(t *testing.T) {
	root := t.TempDir()
	write(t, root, "a/x", "1")
	w := NewWatcher(New(nil), newSink().emit)
	w.ttl = 800 * time.Millisecond // margins wide enough for a slow runner
	defer w.DropAll()
	r, _ := w.Watch("ws1", root, "", []string{"a"})
	time.Sleep(400 * time.Millisecond)
	if _, err := w.Watch("ws1", root, r.WatchID, []string{"a"}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(400 * time.Millisecond) // 800 ms after the first call: it would have expired without the renewal
	if w.Leases() != 1 {
		t.Fatal("a renewed lease expired")
	}
	time.Sleep(1200 * time.Millisecond)
	if w.Leases() != 0 || w.Dirs() != 0 {
		t.Fatalf("expired lease left leases=%d dirs=%d", w.Leases(), w.Dirs())
	}
	// An expired id starts a new lease, and says so by returning another id.
	r2, err := w.Watch("ws1", root, r.WatchID, []string{"a"})
	if err != nil || r2.WatchID == r.WatchID {
		t.Fatalf("after expiry: %+v %v", r2, err)
	}
}

func TestWatchDropAllAndLimits(t *testing.T) {
	root := t.TempDir()
	write(t, root, "a/x", "1")
	sk := newSink()
	w := NewWatcher(New(nil), sk.emit)
	for i := 0; i < MaxWatchLeases; i++ {
		if _, err := w.Watch("ws1", root, "", []string{"a"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := w.Watch("ws1", root, "", []string{"a"}); !errors.Is(err, ErrTooLarge) {
		t.Errorf("17th lease: %v", err)
	}
	if w.Dirs() != 1 {
		t.Errorf("one folder shared by every lease counts once: %d", w.Dirs())
	}
	write(t, root, "a/x", "2")
	time.Sleep(50 * time.Millisecond)
	w.DropAll() // the link ended, with an event still in the debounce
	if w.Leases() != 0 || w.Dirs() != 0 {
		t.Fatalf("leases=%d dirs=%d", w.Leases(), w.Dirs())
	}
	sk.none(t, 500*time.Millisecond)
}

func TestWatchLeavesOutItsOwnTempFiles(t *testing.T) {
	root := t.TempDir()
	sk := newSink()
	w := NewWatcher(New(nil), sk.emit)
	defer w.DropAll()
	if _, err := w.Watch("ws1", root, "", []string{"."}); err != nil {
		t.Fatal(err)
	}
	var own []string
	for _, base := range []string{"a.txt", strings.Repeat("n", 250)} {
		name, err := tempName(base)
		if err != nil {
			t.Fatal(err)
		}
		write(t, root, name, "x")
		own = append(own, name)
	}
	// Someone else's files that look like them are announced.
	others := []string{".a.txt.galopin-nothex.tmp", "a.galopin-0123456789ab.tmp", ".galopin-0123456789ab.tmp.bak"}
	for _, name := range others {
		write(t, root, name, "x")
	}
	sk.collect(t, others, own...)
}
