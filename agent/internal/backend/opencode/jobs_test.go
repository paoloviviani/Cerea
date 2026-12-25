package opencode

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"galopin/internal/backend"
)

// jobServer is opencode's event stream and job routes, driven by hand.
type jobServer struct {
	mu        sync.Mutex
	lines     chan string // "" ends the connection
	list      []map[string]any
	noRoute   bool
	listed    int
	cancelled []string
}

func newJobServer(t *testing.T, cfg func(*Backend)) (*jobServer, *Backend, <-chan backend.BackendEvent) {
	t.Helper()
	s := &jobServer{lines: make(chan string, 16)}
	srv := httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(srv.Close)
	b := fakeServerBackend(t, srv)
	if cfg != nil {
		cfg(b)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	events, err := b.Subscribe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return s, b, events
}

func (s *jobServer) serve(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/api/event":
		w.Header().Set("Content-Type", "text/event-stream")
		w.(http.Flusher).Flush()
		for {
			select {
			case <-r.Context().Done():
				return
			case l := <-s.lines:
				if l == "" {
					return
				}
				fmt.Fprintf(w, "data: %s\n\n", l)
				w.(http.Flusher).Flush()
			}
		}
	case r.URL.Path == "/api/experimental/job":
		s.mu.Lock()
		defer s.mu.Unlock()
		s.listed++
		if s.noRoute {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": s.list})
	case strings.HasSuffix(r.URL.Path, "/cancel"):
		s.mu.Lock()
		s.cancelled = append(s.cancelled, strings.Split(r.URL.Path, "/")[4])
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func job(id, sid, status string, more ...any) map[string]any {
	info := map[string]any{"kind": "shell", "id": id, "sessionID": sid, "status": status,
		"time": map[string]any{"started": time.Now().UnixMilli()}}
	for i := 0; i+1 < len(more); i += 2 {
		info[more[i].(string)] = more[i+1]
	}
	return info
}

func (s *jobServer) send(info map[string]any) {
	body, _ := json.Marshal(map[string]any{"type": "experimental.job.updated",
		"location": map[string]any{"directory": "/w"}, "data": map[string]any{"info": info}})
	s.lines <- string(body)
}

// counts waits for the next background event and renders it.
func counts(t *testing.T, events <-chan backend.BackendEvent) string {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case ev := <-events:
			if ev.Event.Kind != backend.EventBackground {
				continue
			}
			return fmt.Sprintf("%s %d/%d", ev.SessionID, ev.Event.Background.Running, ev.Event.Background.Persistent)
		case <-deadline:
			t.Fatal("no background event")
		}
	}
}

func quiet(t *testing.T, events <-chan backend.BackendEvent) {
	t.Helper()
	select {
	case ev := <-events:
		if ev.Event.Kind == backend.EventBackground {
			t.Fatalf("unexpected background event %s %+v", ev.SessionID, ev.Event.Background)
		}
	case <-time.After(200 * time.Millisecond):
	}
}

func TestShellJobsAreCountedPerSession(t *testing.T) {
	s, _, events := newJobServer(t, nil)
	s.send(job("sh_1", "ses_a", "running"))
	if got := counts(t, events); got != "ses_a 1/0" {
		t.Fatal(got)
	}
	s.send(job("sh_1", "ses_a", "running")) // nothing changed
	s.send(job("ses_kid", "ses_a", "running", "kind", "subagent"))
	quiet(t, events)
	s.send(job("sh_2", "ses_a", "running", "persistent", true))
	if got := counts(t, events); got != "ses_a 1/1" {
		t.Fatal(got)
	}
	s.send(job("sh_1", "ses_a", "completed"))
	if got := counts(t, events); got != "ses_a 0/1" {
		t.Fatal(got)
	}
	s.send(job("sh_2", "ses_a", "cancelled"))
	if got := counts(t, events); got != "ses_a 0/0" {
		t.Fatal(got)
	}
}

func TestShellJobsAreReconciledOnEveryConnection(t *testing.T) {
	s, _, events := newJobServer(t, nil)
	s.send(job("sh_1", "ses_a", "running"))
	counts(t, events)
	s.mu.Lock()
	s.list = []map[string]any{job("sh_2", "ses_b", "running")}
	s.mu.Unlock()
	s.lines <- "" // the stream breaks: sh_1 ended meanwhile
	got := []string{counts(t, events), counts(t, events)}
	slices.Sort(got)
	if !slices.Equal(got, []string{"ses_a 0/0", "ses_b 1/0"}) {
		t.Fatal(got)
	}
	// listed as running, but it ended while the list was in flight: the stream says so
	s.send(job("sh_2", "ses_b", "completed"))
	if got := counts(t, events); got != "ses_b 0/0" {
		t.Fatal(got)
	}
}

func TestAMissingJobRouteIsLoggedOnce(t *testing.T) {
	var mu sync.Mutex
	logged := 0
	s, _, events := newJobServer(t, func(b *Backend) {
		b.cfg.Logf = func(f string, _ ...any) {
			if strings.Contains(f, "list background commands") {
				mu.Lock()
				logged++
				mu.Unlock()
			}
		}
	})
	s.mu.Lock()
	s.noRoute = true
	s.mu.Unlock()
	s.send(job("sh_1", "ses_a", "running"))
	counts(t, events)
	s.lines <- ""
	s.send(job("sh_1", "ses_a", "completed"))
	if got := counts(t, events); got != "ses_a 0/0" {
		t.Fatal(got)
	}
	mu.Lock()
	defer mu.Unlock()
	if logged != 1 {
		t.Errorf("logged %d times", logged)
	}
}

func TestAnOldCommandIsNoLongerWaitedFor(t *testing.T) {
	s, b, events := newJobServer(t, func(b *Backend) { b.cfg.BackgroundLimit = 300 * time.Millisecond })
	s.send(job("sh_1", "ses_a", "running"))
	if got := counts(t, events); got != "ses_a 1/0" {
		t.Fatal(got)
	}
	if got := counts(t, events); got != "ses_a 0/1" {
		t.Fatal(got)
	}
	b.jobs.mu.Lock()
	defer b.jobs.mu.Unlock()
	if b.jobs.timer != nil {
		t.Error("a timer is left with no command waited for")
	}
}

func TestTheBackgroundLimitReadsTheGivenClock(t *testing.T) {
	var mu sync.Mutex
	now := time.Now()
	s, b, events := newJobServer(t, func(b *Backend) {
		b.cfg.Now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	})
	s.send(job("sh_old", "ses_a", "running", "time", map[string]any{"started": now.Add(-7 * time.Hour).UnixMilli()}))
	if got := counts(t, events); got != "ses_a 0/1" {
		t.Fatal(got)
	}
	s.send(job("sh_new", "ses_a", "running"))
	if got := counts(t, events); got != "ses_a 1/1" {
		t.Fatal(got)
	}
	mu.Lock()
	now = now.Add(7 * time.Hour)
	mu.Unlock()
	b.ageJobs()
	if got := counts(t, events); got != "ses_a 0/2" {
		t.Fatal(got)
	}
}

func TestStopBackgroundEndsOnlyWaitedForCommandsOfTheNamedSessions(t *testing.T) {
	s, b, events := newJobServer(t, nil)
	for _, j := range []map[string]any{job("sh_1", "ses_a", "running"),
		job("sh_2", "ses_a", "running", "persistent", true), job("sh_3", "ses_b", "running")} {
		s.send(j)
		counts(t, events)
	}
	had, err := b.StopBackground(context.Background(), []string{"ses_a", "ses_none"})
	if err != nil || !slices.Equal(had, []string{"ses_a"}) {
		t.Fatal(had, err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !slices.Equal(s.cancelled, []string{"sh_1"}) {
		t.Errorf("cancelled %v", s.cancelled)
	}
}

func TestADeletedSessionForgetsItsCommands(t *testing.T) {
	s, _, events := newJobServer(t, nil)
	s.send(job("sh_1", "ses_a", "running"))
	counts(t, events)
	s.lines <- `{"type":"session.deleted","location":{"directory":"/w"},"data":{"sessionID":"ses_a"}}`
	if got := counts(t, events); got != "ses_a 0/0" {
		t.Fatal(got)
	}
}

// opencode persists its jobs: after a restart it lists the old ones as running.
func TestJobsOfAnEarlierProcessAreIgnored(t *testing.T) {
	now := time.Now()
	s, b, events := newJobServer(t, func(b *Backend) { b.cfg.Now = func() time.Time { return now } })
	b.spawning()
	s.mu.Lock()
	s.list = []map[string]any{
		job("sh_old", "ses_a", "running", "persistent", true, "time", map[string]any{"started": now.UnixMilli() - 1}),
		job("sh_new", "ses_b", "running", "time", map[string]any{"started": now.UnixMilli()}),
	}
	s.mu.Unlock()
	s.lines <- ""
	if got := counts(t, events); got != "ses_b 1/0" {
		t.Fatal(got)
	}
	quiet(t, events)
}

// A clock stepped back gives a new command a time before the mark.
func TestAnEventedCommandIsKeptWhateverItsTime(t *testing.T) {
	now := time.Now()
	s, b, events := newJobServer(t, func(b *Backend) { b.cfg.Now = func() time.Time { return now } })
	b.spawning()
	s.lines <- "" // the new process's first list
	quiet(t, events)
	stepped := job("sh_1", "ses_a", "running", "time", map[string]any{"started": now.Add(-time.Minute).UnixMilli()})
	s.send(stepped)
	if got := counts(t, events); got != "ses_a 1/0" {
		t.Fatal(got)
	}
	s.mu.Lock()
	s.list = []map[string]any{stepped}
	s.mu.Unlock()
	s.lines <- "" // the list of the new connection keeps it
	s.send(job("sh_2", "ses_b", "running"))
	if got := counts(t, events); got != "ses_b 1/0" {
		t.Fatal(got)
	}
}

// The old process's last event can be read after the new one was spawned.
func TestALateEventOfTheOldProcessIsDroppedByTheFirstList(t *testing.T) {
	now := time.Now()
	s, b, events := newJobServer(t, func(b *Backend) { b.cfg.Now = func() time.Time { return now } })
	old := job("sh_old", "ses_a", "running", "time", map[string]any{"started": now.UnixMilli() - 1})
	quiet(t, events) // the old process's stream is up, its list read
	b.spawning()
	s.send(old)
	if got := counts(t, events); got != "ses_a 1/0" {
		t.Fatal(got)
	}
	s.mu.Lock()
	s.list = []map[string]any{old}
	s.mu.Unlock()
	s.lines <- ""
	if got := counts(t, events); got != "ses_a 0/0" {
		t.Fatal(got)
	}
}
