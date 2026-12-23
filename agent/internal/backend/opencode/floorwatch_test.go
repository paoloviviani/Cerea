package opencode

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// watched is a fake opencode with one turn running in /ws, whose folder lists
// galopin's plugin as failed. The first fail reads of the running sessions and
// the first interrupt do not work.
type watched struct {
	mu         sync.Mutex
	activeFail int
	interrupts []time.Time
	stopped    bool
}

func (w *watched) backend(t *testing.T) *Backend {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		w.mu.Lock()
		defer w.mu.Unlock()
		switch {
		case r.URL.Path == "/api/plugin":
			_, _ = io.WriteString(rw, `{"data":[{"id":"galopin-floor","source":{"path":"/elsewhere"},"state":{"status":"failed"}}]}`)
		case r.URL.Path == "/api/session/active" && w.activeFail > 0:
			w.activeFail--
			rw.WriteHeader(http.StatusInternalServerError)
		case r.URL.Path == "/api/session/active" && !w.stopped:
			_, _ = io.WriteString(rw, `{"data":{"ses_1":{}}}`)
		case strings.HasSuffix(r.URL.Path, "/interrupt"):
			w.interrupts = append(w.interrupts, time.Now())
			if len(w.interrupts) == 1 {
				rw.WriteHeader(http.StatusInternalServerError)
				return
			}
			w.stopped = true
			rw.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(r.URL.Path, "/permission"):
			_, _ = io.WriteString(rw, `{"data":[]}`)
		default:
			_, _ = io.WriteString(rw, `{"data":{}}`)
		}
	}))
	t.Cleanup(srv.Close)
	b := fakeServerBackend(t, srv)
	b.cfg.Permissions = func() permrules.Layers { return permrules.Layers{} }
	b.cfg.StateDir = t.TempDir()
	b.asm.mu.Lock()
	b.asm.dirs = map[string]string{"ses_1": "/ws"}
	b.asm.mu.Unlock()
	return b
}

func TestTheWatcherRetriesWhatItCouldNotDo(t *testing.T) {
	w := &watched{activeFail: 2}
	b := w.backend(t)
	start := time.Now()
	b.checkRunningSessions(context.Background(), "/ws")
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.interrupts) != 2 || !w.stopped {
		t.Fatalf("interrupts = %d, stopped = %v", len(w.interrupts), w.stopped)
	}
	if d := w.interrupts[1].Sub(start); d > 3*time.Second {
		t.Errorf("stopped after %s, want at once", d)
	}
}

func TestAReconnectChecksTheFoldersAgain(t *testing.T) {
	w := &watched{}
	b := w.backend(t)
	b.noteDir("/ws")
	out := make(chan backend.BackendEvent, 64)
	go func() {
		for range out {
		}
	}()
	defer close(out)
	_ = b.streamOnce(context.Background(), out)
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		w.mu.Lock()
		stopped := w.stopped
		w.mu.Unlock()
		b.perm.floorMu.Lock()
		running := len(b.perm.rechecks)
		b.perm.floorMu.Unlock()
		if stopped && running == 0 {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("stopped = %v, checks running = %d", stopped, running)
		}
	}
}

func TestStopEndsTheChecks(t *testing.T) {
	w := &watched{activeFail: 1000}
	b := w.backend(t)
	b.recheckFloor("/ws")
	time.Sleep(200 * time.Millisecond)
	start := time.Now()
	if err := b.Stop(); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("Stop took %s", d)
	}
	b.perm.floorMu.Lock()
	running := len(b.perm.rechecks)
	b.perm.floorMu.Unlock()
	b.recheckFloor("/ws")
	b.perm.floorMu.Lock()
	defer b.perm.floorMu.Unlock()
	if running != 0 || len(b.perm.rechecks) != 0 {
		t.Errorf("checks still running: %d, %v", running, b.perm.rechecks)
	}
}

func TestStopIsNotHeldByASessionThatCannotBeRead(t *testing.T) {
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/session/active" {
			_, _ = io.WriteString(rw, `{"data":{"ses_1":{},"ses_2":{}}}`)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/session/ses_") {
			select {
			case <-release:
			case <-r.Context().Done():
			}
			return
		}
		_, _ = io.WriteString(rw, `{"data":[]}`)
	}))
	defer srv.Close()
	defer close(release)
	b := fakeServerBackend(t, srv)
	b.cfg.Permissions = func() permrules.Layers { return permrules.Layers{} }
	b.cfg.StateDir = t.TempDir()
	b.recheckFloor("/ws")
	time.Sleep(200 * time.Millisecond)
	start := time.Now()
	if err := b.Stop(); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Errorf("Stop took %s", d)
	}
}

func TestStoppingATurnLeavesALaterTurnsAsk(t *testing.T) {
	var mu sync.Mutex
	var rejected []string
	old, later := mintMessageID(), ""
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case strings.HasSuffix(r.URL.Path, "/interrupt"):
			rw.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(r.URL.Path, "/permission"):
			// a prompt sent once the interrupt has answered
			if later == "" {
				time.Sleep(5 * time.Millisecond)
				later = mintMessageID()
			}
			_, _ = io.WriteString(rw, `{"data":[{"id":"per_old","source":{"type":"tool","messageID":"`+old+`","id":"a"}},`+
				`{"id":"per_new","source":{"type":"tool","messageID":"`+later+`","id":"b"}}]}`)
		case strings.HasSuffix(r.URL.Path, "/reply"):
			parts := strings.Split(r.URL.Path, "/")
			rejected = append(rejected, parts[len(parts)-2])
			rw.WriteHeader(http.StatusNoContent)
		default:
			_, _ = io.WriteString(rw, `{"data":{}}`)
		}
	}))
	defer srv.Close()
	b := fakeServerBackend(t, srv)
	if err := b.Cancel(context.Background(), "/ws", "ses_1"); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(rejected, " ") != "per_old" {
		t.Errorf("rejected %v, want per_old only", rejected)
	}
}

// The folder's plugins could not be read; once they can and galopin's is
// active, the turn is left alone.
func TestATurnIsNotInterruptedOnceThePluginIsSeenActive(t *testing.T) {
	var mu sync.Mutex
	var interrupts int
	want := ""
	srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.URL.Path == "/api/plugin" && interrupts == 0:
			rw.WriteHeader(http.StatusInternalServerError)
		case r.URL.Path == "/api/plugin":
			_, _ = io.WriteString(rw, `{"data":[{"id":"galopin-floor","source":{"path":"`+want+`"},"state":{"status":"active"}}]}`)
		case r.URL.Path == "/api/session/active":
			_, _ = io.WriteString(rw, `{"data":{"ses_1":{}}}`)
		case strings.HasSuffix(r.URL.Path, "/interrupt"):
			interrupts++
			rw.WriteHeader(http.StatusInternalServerError)
		default:
			_, _ = io.WriteString(rw, `{"data":{}}`)
		}
	}))
	defer srv.Close()
	b := fakeServerBackend(t, srv)
	b.cfg.Permissions = func() permrules.Layers { return permrules.Layers{} }
	b.cfg.StateDir = t.TempDir()
	want, _ = floorPluginDir(b.cfg)
	b.asm.mu.Lock()
	b.asm.dirs = map[string]string{"ses_1": "/ws"}
	b.asm.mu.Unlock()
	b.checkRunningSessions(context.Background(), "/ws")
	mu.Lock()
	defer mu.Unlock()
	if interrupts != 1 {
		t.Errorf("interrupts = %d, want only the one made while the plugins could not be read", interrupts)
	}
}
