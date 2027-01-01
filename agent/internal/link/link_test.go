package link

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type fakeCred struct {
	token string
}

func (f *fakeCred) Token(context.Context) (string, error)        { return f.token, nil }
func (f *fakeCred) ForceRefresh(context.Context) (string, error) { return f.token, nil }
func (f *fakeCred) NextRenewal() time.Time                       { return time.Now().Add(time.Hour) }

type fakeHandler struct {
	calls chan string
}

func (h *fakeHandler) Handle(_ context.Context, op string, args json.RawMessage) (any, *OpError) {
	h.calls <- op
	return map[string]any{"echo": op}, nil
}

// serverConn is the minimal server-side driver a test uses to script one
// connection's frames without pulling in a real Cerea.
type serverConn struct {
	t    *testing.T
	conn *websocket.Conn
	// over is set when the owning test starts tearing down. A scripted
	// handler can outlive its test (hijacked websocket connections are not
	// waited on by httptest.Server.Close), and calling t.Fatalf from it then
	// panics "Fail in goroutine after Test... has completed", which fails the
	// whole package. Once over, a failed read/write just ends the handler.
	over *atomic.Bool
}

// fatalf fails the test, unless the test is already over, in which case the
// handler goroutine just exits (the connection died because the test ended).
func (s *serverConn) fatalf(format string, args ...any) {
	s.t.Helper()
	if s.over.Load() {
		runtime.Goexit()
	}
	s.t.Fatalf(format, args...)
}

func (s *serverConn) readType(want string) map[string]any {
	s.t.Helper()
	_, raw, err := s.conn.Read(context.Background())
	if err != nil {
		s.fatalf("reading %s: %v", want, err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		s.fatalf("frame not JSON: %v", err)
	}
	if m["type"] != want {
		s.fatalf("frame type = %v, want %s (frame: %s)", m["type"], want, raw)
	}
	return m
}

func (s *serverConn) send(v any) {
	s.t.Helper()
	body, err := json.Marshal(v)
	if err != nil {
		s.t.Fatal(err)
	}
	if err := s.conn.Write(context.Background(), websocket.MessageText, body); err != nil {
		s.fatalf("writing frame: %v", err)
	}
}

func newFakeCereaServer(t *testing.T, drive func(*serverConn, *http.Request)) *httptest.Server {
	t.Helper()
	var srv *httptest.Server
	over := new(atomic.Bool)
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			Subprotocols: []string{"pystino-machine.v1"},
		})
		if err != nil {
			if !over.Load() {
				t.Errorf("server accept: %v", err)
			}
			return
		}
		sc := &serverConn{t: t, conn: conn, over: over}
		drive(sc, r)
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { over.Store(true) }) // runs first (LIFO)
	return srv
}

// TestHandshakeAndPairingGate pins the wire handshake (hello -> welcome)
// and PROTOCOL.md §4's confirmation gate: a req before "paired" is refused
// forbidden without ever reaching the Handler, and one after is dispatched
// normally.
func TestHandshakeAndPairingGate(t *testing.T) {
	handler := &fakeHandler{calls: make(chan string, 4)}
	var gotAuth, gotMachineID, gotMachineName string
	done := make(chan struct{})

	srv := newFakeCereaServer(t, func(sc *serverConn, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotMachineID = r.Header.Get("X-Pystino-Machine-Id")
		gotMachineName = r.Header.Get("X-Pystino-Machine-Name")

		sc.readType("hello")
		sc.send(map[string]any{"type": "welcome", "deviceId": "dev1", "status": "pending"})

		sc.send(map[string]any{"type": "req", "id": "r1", "op": "session.list", "args": map[string]any{}})
		res := sc.readType("res")
		if res["ok"] != false {
			t.Errorf("pre-pairing req: ok = %v, want false", res["ok"])
		}
		errObj, _ := res["error"].(map[string]any)
		if errObj["code"] != "forbidden" {
			t.Errorf("pre-pairing req: error.code = %v, want forbidden", errObj["code"])
		}

		sc.send(map[string]any{"type": "status", "status": "paired"})
		sc.send(map[string]any{"type": "req", "id": "r2", "op": "session.list", "args": map[string]any{}})
		res2 := sc.readType("res")
		if res2["ok"] != true {
			t.Errorf("post-pairing req: ok = %v, want true", res2["ok"])
		}
		result, _ := res2["result"].(map[string]any)
		if result["echo"] != "session.list" {
			t.Errorf("post-pairing req: result = %v", res2["result"])
		}
		close(done)
	})

	l := New(Config{
		CereaOrigin: srv.URL,
		MachineID:   "machine-123",
		MachineName: "test box",
		Cred:        &fakeCred{token: "tok-abc"},
		Hello: func() Hello {
			return Hello{Agent: AgentInfo{Version: "0.1.0", OS: "linux", Arch: "amd64", Hostname: "h"}}
		},
		Handler: handler,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	runErr := make(chan error, 1)
	go func() { runErr <- l.Run(ctx) }()

	select {
	case <-done:
	case <-time.After(4 * time.Second):
		t.Fatal("server-side script never completed")
	}
	cancel()
	if err := <-runErr; err != nil && err != context.DeadlineExceeded && err != context.Canceled {
		t.Fatalf("Run: %v", err)
	}

	select {
	case op := <-handler.calls:
		if op != "session.list" {
			t.Errorf("handler called with op %q", op)
		}
	default:
		t.Fatal("handler was never called for the post-pairing req")
	}
	if gotAuth != "Bearer tok-abc" {
		t.Errorf("Authorization header = %q", gotAuth)
	}
	if gotMachineID != "machine-123" || gotMachineName != "test box" {
		t.Errorf("machine headers = %q / %q", gotMachineID, gotMachineName)
	}
}

// TestClose4403StopsReconnecting pins PROTOCOL.md §3: a 4403 close means
// revoked, and Run must return without reconnecting.
func TestClose4403StopsReconnecting(t *testing.T) {
	srv := newFakeCereaServer(t, func(sc *serverConn, r *http.Request) {
		sc.readType("hello")
		sc.send(map[string]any{"type": "welcome", "deviceId": "dev1", "status": "pending"})
		_ = sc.conn.Close(websocket.StatusCode(4403), "revoked")
	})

	l := New(Config{
		CereaOrigin: srv.URL,
		Cred:        &fakeCred{token: "tok"},
		Hello:       func() Hello { return Hello{} },
		Handler:     &fakeHandler{calls: make(chan string, 1)},
		MinBackoff:  10 * time.Millisecond,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := l.Run(ctx)
	if err == nil {
		t.Fatal("Run must return an error on 4403")
	}
	if ctx.Err() != nil {
		t.Fatalf("Run took the whole timeout instead of stopping on 4403: %v", ctx.Err())
	}
}

// TestClose4403DuringWelcomeIsTerminal is the live failure: Cerea refuses a
// revoked machine id right after the hello, before any welcome, and the link
// must stop instead of reconnecting forever. It dials exactly once.
func TestClose4403DuringWelcomeIsTerminal(t *testing.T) {
	var dials atomic.Int32
	srv := newFakeCereaServer(t, func(sc *serverConn, r *http.Request) {
		dials.Add(1)
		sc.readType("hello")
		_ = sc.conn.Close(websocket.StatusCode(4403), "this machine was revoked")
	})

	l := New(Config{
		CereaOrigin: srv.URL,
		Cred:        &fakeCred{token: "tok"},
		Hello:       func() Hello { return Hello{} },
		Handler:     &fakeHandler{calls: make(chan string, 1)},
		MinBackoff:  10 * time.Millisecond,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := l.Run(ctx)
	if !errors.Is(err, ErrRevoked) {
		t.Fatalf("Run = %v, want ErrRevoked", err)
	}
	if n := dials.Load(); n != 1 {
		t.Fatalf("dialled %d times, want exactly 1 (no reconnect after 4403)", n)
	}
}

// TestPublishEventSendsFrame pins the outward event push shape.
func TestPublishEventSendsFrame(t *testing.T) {
	done := make(chan struct{})
	var gotEvent map[string]any

	srv := newFakeCereaServer(t, func(sc *serverConn, r *http.Request) {
		sc.readType("hello")
		sc.send(map[string]any{"type": "welcome", "deviceId": "dev1", "status": "paired"})
		frame := sc.readType("event")
		gotEvent = frame
		close(done)
	})

	l := New(Config{
		CereaOrigin: srv.URL,
		Cred:        &fakeCred{token: "tok"},
		Hello:       func() Hello { return Hello{} },
		Handler:     &fakeHandler{calls: make(chan string, 1)},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	go l.Run(ctx)

	// Wait for pairing before publishing — PublishEvent needs a live conn.
	deadline := time.Now().Add(2 * time.Second)
	for !l.Paired() {
		if time.Now().After(deadline) {
			t.Fatal("never became paired")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := l.PublishEvent("s1", "epoch1", 3, "root1", json.RawMessage(`{"kind":"status","status":"busy"}`)); err != nil {
		t.Fatalf("PublishEvent: %v", err)
	}

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("server never saw the event frame")
	}
	if gotEvent["sessionId"] != "s1" || gotEvent["epoch"] != "epoch1" {
		t.Errorf("event frame = %+v", gotEvent)
	}
	if seq, _ := gotEvent["seq"].(float64); seq != 3 {
		t.Errorf("event.seq = %v, want 3", gotEvent["seq"])
	}
	if gotEvent["rootSessionId"] != "root1" {
		t.Errorf("event.rootSessionId = %v, want root1", gotEvent["rootSessionId"])
	}
}

// rotatingCred models the shim: Token returns the cached token until it is
// within its skew of expiry, ForceRefresh rotates it and moves NextRenewal
// on, as a real refresh does. Its renewal starts already due.
type rotatingCred struct {
	mu       sync.Mutex
	n        int
	next     time.Time
	forced   int
	tokenHit int
}

func (c *rotatingCred) Token(context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.tokenHit++
	return fmt.Sprintf("tok-%d", c.n), nil
}

func (c *rotatingCred) ForceRefresh(context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.forced++
	c.n++
	c.next = time.Now().Add(time.Hour)
	return fmt.Sprintf("tok-%d", c.n), nil
}

func (c *rotatingCred) NextRenewal() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.next
}

// TestRenewalRotatesOnceInsteadOfFlooding pins the renewal fix. The loop used
// to call Token at 70% of the lifetime; Token returned the same, unexpired
// token, the renewal instant stayed in the past, and the loop pushed that same
// token again and again with no wait until the last minute of its life — a
// flood the chat validated one by one (for GitLab, a token-info call each),
// with the real rotation queued behind it. A due renewal now rotates the token
// (ForceRefresh) and pushes it once.
func TestRenewalRotatesOnceInsteadOfFlooding(t *testing.T) {
	cred := &rotatingCred{next: time.Now().Add(-time.Minute)}
	auths := make(chan string, 1000)
	srv := newFakeCereaServer(t, func(sc *serverConn, r *http.Request) {
		sc.readType("hello")
		sc.send(map[string]any{"type": "welcome", "deviceId": "dev1", "status": "paired"})
		for {
			_, raw, err := sc.conn.Read(context.Background())
			if err != nil {
				return
			}
			var m map[string]any
			if json.Unmarshal(raw, &m) == nil && m["type"] == "auth" {
				auths <- fmt.Sprint(m["token"])
			}
		}
	})
	l := New(Config{
		CereaOrigin: srv.URL,
		MachineID:   "machine-123",
		MachineName: "test box",
		Cred:        cred,
		Hello:       func() Hello { return Hello{} },
		Handler:     &fakeHandler{calls: make(chan string, 4)},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go func() { _ = l.Run(ctx) }()
	time.Sleep(700 * time.Millisecond)
	cancel()

	var got []string
	for {
		select {
		case tok := <-auths:
			got = append(got, tok)
			continue
		default:
		}
		break
	}
	if len(got) != 1 || got[0] != "tok-1" {
		t.Fatalf("auth frames = %d (%v…), want exactly one, with the rotated token tok-1", len(got), head(got))
	}
	cred.mu.Lock()
	defer cred.mu.Unlock()
	if cred.forced != 1 {
		t.Errorf("ForceRefresh calls = %d, want 1", cred.forced)
	}
}

func head(s []string) []string {
	if len(s) > 3 {
		return s[:3]
	}
	return s
}

// A refused upgrade (403 "Sign in to Cerea once...") must surface Cerea's
// reason, not only the status.
func TestRefusedUpgradeLogsServerReason(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "Sign in to Cerea once before connecting a machine", http.StatusForbidden)
	}))
	t.Cleanup(srv.Close)
	l := New(Config{
		CereaOrigin: srv.URL,
		Cred:        &fakeCred{token: "tok"},
		Hello:       func() Hello { return Hello{} },
		Handler:     &fakeHandler{calls: make(chan string, 1)},
	})
	err := l.runOnce(context.Background())
	if err == nil || !strings.Contains(err.Error(), "Sign in to Cerea once before connecting a machine") ||
		!strings.Contains(err.Error(), "403") {
		t.Fatalf("error = %v, want the status and the body text", err)
	}
}

// TestConnectedFollowsTheWelcome pins Connected, which the macOS app's status
// file reports: false before the welcome, true after it, false once the
// connection is gone.
func TestConnectedFollowsTheWelcome(t *testing.T) {
	release := make(chan struct{})
	srv := newFakeCereaServer(t, func(sc *serverConn, r *http.Request) {
		sc.readType("hello")
		sc.send(map[string]any{"type": "welcome", "deviceId": "dev1", "status": "paired"})
		<-release
		sc.conn.Close(websocket.StatusNormalClosure, "bye")
	})
	l := New(Config{
		CereaOrigin: srv.URL,
		Cred:        &fakeCred{token: "tok"},
		Hello:       func() Hello { return Hello{} },
		Handler:     &fakeHandler{calls: make(chan string, 1)},
		MinBackoff:  time.Hour, MaxBackoff: time.Hour,
	})
	if l.Connected() {
		t.Fatal("connected before Run")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	go l.Run(ctx)
	deadline := time.Now().Add(2 * time.Second)
	for !l.Connected() {
		if time.Now().After(deadline) {
			t.Fatal("never connected")
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(release)
	for l.Connected() {
		if time.Now().After(deadline.Add(2 * time.Second)) {
			t.Fatal("still connected after the server went")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

type limitedCred struct {
	fakeCred
	mu    sync.Mutex
	times []time.Time
	wait  time.Duration
}

type waitErr struct{ d time.Duration }

func (e waitErr) Error() string             { return "rate-limited" }
func (e waitErr) RetryAfter() time.Duration { return e.d }

func (c *limitedCred) Token(context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.times = append(c.times, time.Now())
	return "", waitErr{c.wait}
}

// A credential that is waiting out the sign-in server's rate limit says how
// long; the link must not ask for a token again before then.
func TestRunHonoursARetryAfterFromTheCredential(t *testing.T) {
	cred := &limitedCred{wait: 400 * time.Millisecond}
	var logs []string
	var lmu sync.Mutex
	l := New(Config{
		CereaOrigin: "http://127.0.0.1:1",
		Cred:        cred,
		Hello:       func() Hello { return Hello{} },
		Handler:     &fakeHandler{calls: make(chan string, 1)},
		MinBackoff:  10 * time.Millisecond,
		MaxBackoff:  20 * time.Millisecond,
		Logf:        func(f string, a ...any) { lmu.Lock(); logs = append(logs, fmt.Sprintf(f, a...)); lmu.Unlock() },
	})
	ctx, cancel := context.WithTimeout(context.Background(), 1100*time.Millisecond)
	defer cancel()
	_ = l.Run(ctx)
	cred.mu.Lock()
	defer cred.mu.Unlock()
	if len(cred.times) < 2 {
		t.Fatalf("token asked %d times", len(cred.times))
	}
	if gap := cred.times[1].Sub(cred.times[0]); gap < 390*time.Millisecond {
		t.Fatalf("asked again after %v, want at least the 400ms the credential named", gap)
	}
	lmu.Lock()
	defer lmu.Unlock()
	if len(logs) == 0 || !strings.Contains(logs[0], "reconnecting in 400ms") {
		t.Fatalf("log: %v", logs)
	}
}

func TestMachineUpgradeHasItsOwnOpTimeout(t *testing.T) {
	cfg := New(Config{}).cfg
	if got := opTimeout(cfg, "machine.upgrade"); got < 60*time.Second {
		t.Fatalf("machine.upgrade timeout %s is below Cerea's 60s", got)
	}
	for _, op := range []string{"session.revert", "session.revertPreview"} {
		if got := opTimeout(cfg, op); got != time.Minute {
			t.Errorf("%s: %v", op, got)
		}
	}
	if got := opTimeout(cfg, "session.list"); got != cfg.DefaultOpTimeout {
		t.Fatalf("other ops keep the default, got %s", got)
	}
}

// welcome.features.ownModels reaches the machine before anything that came
// with the welcome; a welcome awaiting confirmation that leaves it out says
// nothing.
func TestWelcomeCarriesOwnModels(t *testing.T) {
	for _, c := range []struct {
		name, status string
		features     map[string]any
		want         []string
	}{
		{"off", "paired", map[string]any{"ownModels": false}, []string{"false"}},
		{"older Cerea", "paired", nil, []string{"none"}},
		{"pending, silent", "pending", nil, nil},
		{"pending, off", "pending", map[string]any{"ownModels": false}, []string{"false"}},
	} {
		got := make(chan string, 4)
		welcomed := make(chan struct{})
		srv := newFakeCereaServer(t, func(sc *serverConn, _ *http.Request) {
			sc.readType("hello")
			welcome := map[string]any{"type": "welcome", "deviceId": "d", "status": c.status}
			if c.features != nil {
				welcome["features"] = c.features
			}
			sc.send(welcome)
		})
		ctx, cancel := context.WithCancel(context.Background())
		l := New(Config{
			CereaOrigin: srv.URL, MachineID: "m", MachineName: "n", Cred: &fakeCred{token: "t"},
			Hello:   func() Hello { return Hello{} },
			Handler: &fakeHandler{calls: make(chan string, 1)},
			OnOwnModels: func(v *bool) {
				if v == nil {
					got <- "none"
					return
				}
				got <- strconv.FormatBool(*v)
			},
			OnWelcome: func() {
				select {
				case welcomed <- struct{}{}:
				default:
				}
			},
		})
		done := make(chan struct{})
		go func() { defer close(done); _ = l.Run(ctx) }()
		select {
		case <-welcomed:
		case <-time.After(4 * time.Second):
			t.Fatalf("%s: never welcomed", c.name)
		}
		cancel()
		<-done
		var seen []string
		if len(got) > 0 {
			seen = []string{<-got}
		}
		if !slices.Equal(seen, c.want) {
			t.Errorf("%s: told %v, want %v", c.name, seen, c.want)
		}
	}
}
