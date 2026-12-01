package opencode

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestHelperOpencodeServe is a stand-in for `opencode serve`, run through the
// test binary: it binds --port like opencode does (exit 1 when the port is
// taken, as the real one does on EADDRINUSE) and answers /api/info.
func TestHelperOpencodeServe(t *testing.T) {
	if os.Getenv("GO_WANT_FAKE_OPENCODE") != "1" {
		return
	}
	port := os.Getenv("FAKE_OPENCODE_PORT")
	l, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		fmt.Fprintln(os.Stderr, "request failed Authorization: Bearer planted-bearer-0123456789")
		fmt.Fprintln(os.Stderr, "config token=sk-planted-0123456789abcdef password echo:", os.Getenv("OPENCODE_SERVER_PASSWORD"))
		fmt.Fprintln(os.Stderr, "Failed to start server. Is port", port, "in use?")
		os.Exit(1)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/info", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "{}") })
	_ = http.Serve(l, mux)
	os.Exit(0)
}

// A port that was free when picked can be taken before opencode binds it (any
// outbound connection of the box can draw it as its source port, and a
// long-lived one keeps it). opencode then exits 1 on every retry of that same
// port, so the machine never gets a coding agent (the e2e flake in
// code-machine-parity.spec.ts:137: "opencode: exited (exit status 1)" for the
// whole test). The supervisor must pick another port.
func TestSupervisorRepicksPortWhenOpencodeCannotBindIt(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	// The fake reads its port from its own --port argument.
	script := fmt.Sprintf(`#!/bin/sh
case "$1" in
--version) echo 2.4.1; exit 0;;
esac
while [ $# -gt 0 ]; do [ "$1" = --port ] && port="$2"; shift; done
GO_WANT_FAKE_OPENCODE=1 FAKE_OPENCODE_PORT=$port exec %q -test.run=TestHelperOpencodeServe
`, os.Args[0])
	bin := filepath.Join(dir, "opencode")
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	// Hold a port, and make the first pick return it: the collision.
	held, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	heldPort := held.Addr().(*net.TCPAddr).Port
	picks := 0
	pickPort = func() (int, error) {
		picks++
		if picks == 1 {
			return heldPort, nil
		}
		return pickFreePort()
	}
	t.Cleanup(func() { pickPort = pickFreePort })

	var mu sync.Mutex
	var logged strings.Builder
	logf := func(f string, a ...any) {
		mu.Lock()
		defer mu.Unlock()
		fmt.Fprintf(&logged, f+"\n", a...)
	}
	b := New(Config{Bin: bin, Hostname: "127.0.0.1", StartupTimeout: 20 * time.Second, Password: "pw-planted-9876543210", Logf: logf})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := b.Start(ctx); err != nil {
		t.Fatalf("Start must recover from a taken port, got: %v", err)
	}
	t.Cleanup(func() { _ = b.Stop() })
	if got := int(b.port.Load()); got == heldPort {
		t.Fatalf("still on the taken port %d", got)
	}
	mu.Lock()
	out := logged.String()
	mu.Unlock()
	// The failed start's stderr tail is in the log, with the port it tried...
	if !strings.Contains(out, "Failed to start server. Is port") || !strings.Contains(out, fmt.Sprintf("port %d)", heldPort)) {
		t.Errorf("the log should carry the failed start's stderr and port, got:\n%s", out)
	}
	// ...and nothing secret.
	for _, secret := range []string{"planted-bearer-0123456789", "sk-planted-0123456789abcdef", "pw-planted-9876543210"} {
		if strings.Contains(out, secret) {
			t.Errorf("secret %q reached the log:\n%s", secret, out)
		}
	}
}

func TestStderrTailIsBoundedAndRedacted(t *testing.T) {
	tb := &tailBuf{}
	for i := 0; i < 500; i++ {
		fmt.Fprintf(tb, "line %d\n", i)
	}
	got := tb.tail()
	if n := len(strings.Split(got, "\n")); n > stderrTailLines {
		t.Errorf("tail has %d lines, cap is %d", n, stderrTailLines)
	}
	if !strings.HasSuffix(got, "line 499") || strings.Contains(got, "line 0\n") {
		t.Errorf("tail should end at the newest line, got %q", got)
	}
	red := redactSecrets("Authorization: Basic dXNlcjpwYXNz\nAPI_KEY=abcdef123456\nJWT eyJhbGciOiJIUzI1.eyJzdWIiOiIx.sig", "exactsecretvalue")
	for _, s := range []string{"dXNlcjpwYXNz", "abcdef123456", "eyJzdWIiOiIx"} {
		if strings.Contains(red, s) {
			t.Errorf("%q survived redaction: %s", s, red)
		}
	}
}
