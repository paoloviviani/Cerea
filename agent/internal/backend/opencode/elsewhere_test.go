package opencode

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// A turn the database says is running, that this server does not run and that was
// written to lately, is another program's.
func TestOpenElsewhere(t *testing.T) {
	now := time.Now().UnixMilli()
	old := now - int64(time.Hour/time.Millisecond)
	for name, c := range map[string]struct {
		busy, idle, updated int64
		active              bool
		want                bool
	}{
		"running elsewhere":    {now, now - 1000, now, false, true},
		"running here":         {now, now - 1000, now, true, false},
		"ended":                {now - 1000, now, now, false, false},
		"left behind by crash": {old, 0, old, false, false},
		"long but writing":     {old, 0, now, false, true},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/session/ses_1":
				_, _ = fmt.Fprintf(w, `{"data":{"id":"ses_1","time":{"busy":%d,"idle":%d,"updated":%d}}}`, c.busy, c.idle, c.updated)
			case "/api/session/active":
				if c.active {
					_, _ = io.WriteString(w, `{"data":{"ses_1":{}}}`)
					return
				}
				_, _ = io.WriteString(w, `{"data":{}}`)
			default:
				http.NotFound(w, r)
			}
		}))
		if got := fakeServerBackend(t, srv).OpenElsewhere(context.Background(), "/w", "ses_1"); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
		srv.Close()
	}
}

// A turn of ours that a restart of galopin cut short stays busy in the database:
// it is not a terminal's. One begun there afterwards is.
func TestOurOwnTurnAfterARestartIsNotElsewhere(t *testing.T) {
	var busy int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/session/active" {
			_, _ = io.WriteString(w, `{"data":{}}`)
			return
		}
		_, _ = fmt.Fprintf(w, `{"data":{"id":"ses_1","time":{"busy":%d,"idle":0,"updated":%d}}}`, busy, busy)
	}))
	defer srv.Close()
	state := t.TempDir()
	start := func() *Backend {
		b := fakeServerBackend(t, srv)
		b2 := New(Config{Hostname: b.cfg.Hostname, Port: b.cfg.Port, Password: "x", StateDir: state})
		return b2
	}
	busy = time.Now().UnixMilli()
	start().translateEvent("/w", "session.status", map[string]any{"sessionID": "ses_1", "status": map[string]any{"type": "busy"}})

	again := start()
	if again.OpenElsewhere(context.Background(), "/w", "ses_1") {
		t.Error("our own turn reads as a terminal's")
	}
	busy = time.Now().Add(time.Second).UnixMilli()
	if !again.OpenElsewhere(context.Background(), "/w", "ses_1") {
		t.Error("a turn begun elsewhere since is not seen")
	}
}

// A stored answer with no end of its own is read again while it is being
// written, and once it has one; one cut short is not read again for ever.
func TestAnAnswerCutShortIsNotReadForEver(t *testing.T) {
	var completed, busy int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/session/active":
			_, _ = io.WriteString(w, `{"data":{}}`)
		case "/api/session/ses_1":
			_, _ = fmt.Fprintf(w, `{"data":{"id":"ses_1","time":{"busy":%d,"idle":1,"updated":%d}}}`, busy, busy)
		case "/api/session/ses_1/message":
			_, _ = fmt.Fprintf(w, `{"data":[{"id":"msg_1","type":"assistant","time":{"created":1,"completed":%d}}]}`, completed)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	b := fakeServerBackend(t, srv)
	// what is held of it never ended
	held := func(_ string, done bool) bool { return !done }
	changed := func() bool { return b.Changed(context.Background(), "/w", "ses_1", held) }
	if changed() {
		t.Error("cut short: read again")
	}
	busy = time.Now().UnixMilli()
	if !changed() {
		t.Error("being written elsewhere: not read again")
	}
	busy, completed = 0, 2
	if !changed() {
		t.Error("ended since: not read again")
	}
}
