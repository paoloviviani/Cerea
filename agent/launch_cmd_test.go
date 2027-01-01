package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"galopin/internal/policy"
	"galopin/packaging"
)

// syncBuffer is a bytes.Buffer the background connectors listing may write to
// while a test reads.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// launchRig enrolls against the fake IdP/gateway into a temp state dir on a
// free shim port and writes a fake opencode that records how it was started.
type launchRig struct {
	creds     string
	state     string
	port      int
	ln        net.Listener // holds port until a test hands it to the code under test
	record    string
	fakeBin   string
	creds_    *credentials
	baseEnv   []string
	stderrBuf syncBuffer
}

func newLaunchRig(t *testing.T, exitCode int, version string) *launchRig {
	t.Helper()
	root := t.TempDir()
	t.Setenv("XDG_RUNTIME_DIR", filepath.Join(root, "run"))
	if err := os.MkdirAll(filepath.Join(root, "run"), 0o700); err != nil {
		t.Fatal(err)
	}
	// enroll writes the shim port into credentials and opencode.json and
	// probes it itself (pickShimAddr, which cannot hold a listener: serve
	// binds the persisted port later), so the port is chosen here and freed
	// for that one call. Right after enroll the rig binds the port again and
	// keeps it until the test hands it over, so the only gap another process
	// can use is the few instructions between enroll's probe and the re-bind,
	// not the whole test. A test that lets the code under test bind the port
	// itself (launchOpencode and friends, via r.opts) releases it at that
	// call; a test that starts the proxy directly hands r.takeListener() over
	// and has no gap at all.
	pre, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	r := &launchRig{state: filepath.Join(root, "galopin"), port: pre.Addr().(*net.TCPAddr).Port}
	_ = pre.Close()
	t.Cleanup(r.release)
	r.creds = filepath.Join(r.state, "credentials.json")
	srv := fakeEnrollServer(t)
	opts := &enrollOptions{
		discover: true, issuer: srv.URL, gateway: srv.URL, clientID: "opencode-enrollment",
		device: true, group: "team", creds: r.creds, shimPort: r.port, yes: true, maxTerminals: 8,
	}
	if err := enroll(context.Background(), opts); err != nil {
		t.Fatalf("enroll: %v", err)
	}
	if r.creds_, err = loadCredentials(r.creds); err != nil {
		t.Fatal(err)
	}
	r.port = r.creds_.ShimPort
	if r.ln, err = net.Listen("tcp", net.JoinHostPort("127.0.0.1", itPortStr(r.port))); err != nil {
		t.Fatalf("rig: the shim port enroll chose was taken before the rig could hold it: %v", err)
	}
	r.record = filepath.Join(root, "record")
	r.fakeBin = filepath.Join(root, "opencode")
	script := `#!/bin/sh
if [ "$1" = "--version" ]; then echo ` + version + `; exit 0; fi
{
  echo "ARGS:$*"
  echo "CWD:$(pwd)"
  for v in ANTHROPIC_API_KEY OPENAI_API_KEY OPENROUTER_API_KEY OPENCODE_CONFIG OPENCODE_CONFIG_CONTENT OPENCODE_DISABLE_PROJECT_CONFIG TMPDIR OPENCODE_SERVER_PASSWORD; do
    eval "echo \"$v=\${$v-<unset>}\""
  done
} > ` + r.record + `
while IFS= read -r l || [ -n "$l" ]; do echo "$l"; done < "$OPENCODE_CONFIG" > ` + r.record + `.cfg
exit ` + string(rune('0'+exitCode)) + `
`
	if err := os.WriteFile(r.fakeBin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	r.baseEnv = append(os.Environ(),
		"ANTHROPIC_API_KEY=sk-ant-leak", "OPENAI_API_KEY=sk-leak", "OPENROUTER_API_KEY=or-leak",
		"OPENCODE_SERVER_PASSWORD=x", "OPENCODE_CONFIG_CONTENT={\"model\":\"evil/x\"}")
	return r
}

// release frees the rig's port for code that binds it itself. It is safe to
// call more than once and after takeListener.
func (r *launchRig) release() {
	if r.ln != nil {
		_ = r.ln.Close()
		r.ln = nil
	}
}

// takeListener hands the bound port to the caller, who now owns closing it.
func (r *launchRig) takeListener() net.Listener {
	ln := r.ln
	r.ln = nil
	return ln
}

func (r *launchRig) opts(args ...string) launchOptions {
	r.release()
	return launchOptions{credsPath: r.creds, opencodeBin: r.fakeBin, args: args, stderr: &r.stderrBuf, env: r.baseEnv}
}

func (r *launchRig) recorded(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(r.record)
	if err != nil {
		t.Fatalf("the fake opencode did not run: %v", err)
	}
	return string(b)
}

func TestLaunchNotEnrolled(t *testing.T) {
	dir := t.TempDir()
	err := launchOpencode(context.Background(), launchOptions{credsPath: filepath.Join(dir, "credentials.json"), opencodeBin: "/bin/true"})
	if err == nil || !strings.Contains(err.Error(), "galopin enroll") {
		t.Fatalf("err = %v, want a 'run galopin enroll first' error", err)
	}
}

func TestLaunchPassesArgsEnvAndExitCode(t *testing.T) {
	r := newLaunchRig(t, 7, packaging.OpencodeVersion())
	err := launchOpencode(context.Background(), r.opts("run", "--model", "x y", "-c"))
	var ee exitError
	if !errors.As(err, &ee) || ee.code != 7 {
		t.Fatalf("err = %v, want exit code 7", err)
	}
	rec := r.recorded(t)
	for _, want := range []string{
		// 2.x has no --pure: the user's args reach opencode untouched
		"ARGS:run --standalone --model x y -c",
		"ANTHROPIC_API_KEY=<unset>", "OPENAI_API_KEY=<unset>", "OPENROUTER_API_KEY=<unset>",
		"OPENCODE_SERVER_PASSWORD=<unset>",
		"OPENCODE_CONFIG=" + r.creds_.OpencodeConfig,
	} {
		if !strings.Contains(rec, want) {
			t.Errorf("record lacks %q:\n%s", want, rec)
		}
	}
	// a project's own setup is loaded
	if strings.Contains(rec, "OPENCODE_DISABLE_PROJECT_CONFIG=1") {
		t.Errorf("project config is off:\n%s", rec)
	}
	if strings.Contains(rec, "evil/x") {
		t.Errorf("an inherited OPENCODE_CONFIG_CONTENT reached opencode:\n%s", rec)
	}
	// the provider key is this launch's secret, not the long-lived one in opencode.json
	if !strings.Contains(rec, `"apiKey":"gl-`) || strings.Contains(rec, r.creds_.ShimSecret) {
		t.Errorf("opencode was not given a per-launch provider key:\n%s", rec)
	}
	if !strings.Contains(rec, `"baseURL":"http://127.0.0.1:`+itPortStr(r.port)+`/v1"`) {
		t.Errorf("opencode is not pointed at the launch's proxy:\n%s", rec)
	}
	if b, _ := os.ReadFile(r.creds_.OpencodeConfig); !strings.Contains(string(b), r.creds_.ShimSecret) {
		t.Errorf("enroll's opencode.json was modified")
	}
	if !strings.Contains(rec, `"permissions"`) || !strings.Contains(rec, `"ask"`) {
		t.Errorf("OPENCODE_CONFIG_CONTENT lacks the ask floor:\n%s", rec)
	}
	for _, line := range strings.Split(rec, "\n") {
		if strings.HasPrefix(line, "TMPDIR=") && (strings.Contains(line, "<unset>") || !strings.Contains(line, "opencode-launch-")) {
			t.Errorf("TMPDIR not galopin's private launch dir: %s", line)
		}
	}
	stderr := r.stderrBuf.String()
	want := "galopin: local opencode, billed to team; not supervised by Cerea (no Plan/Ask/Auto, no approval model log)"
	if !strings.Contains(stderr, want) {
		t.Errorf("startup line missing; stderr:\n%s", stderr)
	}
	if strings.Contains(stderr, "warning") {
		t.Errorf("unexpected warning at the pinned version:\n%s", stderr)
	}
	// the in-process proxy is gone and the temp dir removed
	ln, lerr := net.Listen("tcp", net.JoinHostPort("127.0.0.1", itPortStr(r.port)))
	if lerr != nil {
		t.Fatalf("proxy still holds the port after exit: %v", lerr)
	}
	ln.Close()
}

func TestLaunchWarnsOnVersionMismatch(t *testing.T) {
	r := newLaunchRig(t, 0, "0.0.1")
	if err := launchOpencode(context.Background(), r.opts()); err != nil {
		t.Fatal(err)
	}
	if s := r.stderrBuf.String(); !strings.Contains(s, "opencode 0.0.1") || !strings.Contains(s, "tested against "+packaging.OpencodeVersion()) {
		t.Errorf("no version warning:\n%s", s)
	}
	if _, err := os.Stat(r.record); err != nil {
		t.Errorf("a version mismatch must not stop the launch: %v", err)
	}
}

func TestEnsureProxyStartsAndStopsThenReuses(t *testing.T) {
	logf := func(string, ...any) {}
	// The test binds the port itself and hands the live listener to the
	// proxy, so no other process can take the port in a gap (a free port
	// probed and then closed is not safe: another process can take it).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	r := newLaunchRig(t, 0, "x")
	r.port = port
	r.creds_.ShimPort = port
	stop1, sh1, err := serveProxyOn(r.creds_, r.creds, ln, port, logf)
	if err != nil {
		t.Fatalf("first: %v", err)
	}
	if sh1 == nil {
		t.Fatal("first: reused a proxy, want a fresh in-process proxy")
	}
	// a second launcher while the first runs reuses it: never two on the port
	stop2, reused2, err := ensureProxy(r.creds_, r.creds, r.port, logf)
	if err != nil || !reused2 {
		t.Fatalf("second: reused=%v err=%v, want reuse", reused2, err)
	}
	stop2() // reuse's stop must not take the owner's proxy down
	if !shimIsOurs(net.JoinHostPort("127.0.0.1", itPortStr(r.port)), r.creds_.ShimSecret) {
		t.Fatal("reuse's stop closed the proxy it did not start")
	}
	stop1()
	ln2, lerr := net.Listen("tcp", net.JoinHostPort("127.0.0.1", itPortStr(r.port)))
	if lerr != nil {
		t.Fatalf("port still held after stop: %v", lerr)
	}
	ln2.Close()
}

func TestEnsureProxyRefusesAForeignListener(t *testing.T) {
	r := newLaunchRig(t, 0, "x")
	ln := r.takeListener()
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	if _, _, err := ensureProxy(r.creds_, r.creds, r.port, func(string, ...any) {}); err == nil || !strings.Contains(err.Error(), "not this machine's galopin proxy") {
		t.Fatalf("err = %v, want a refusal naming the port holder", err)
	}
}

func TestLaunchUnknownTool(t *testing.T) {
	err := runLaunch([]string{"nosuchtool"})
	var ee exitError
	if !errors.As(err, &ee) || ee.code != 2 || !strings.Contains(err.Error(), "supported: opencode, goose, vibe, claude") {
		t.Fatalf("err = %v", err)
	}
}

func itPortStr(p int) string { return strconv.Itoa(p) }

// A machine enrolled with another engine records no opencode.json by design:
// launch builds a temporary one from gateway discovery, pointed at its own
// proxy, and removes it afterwards. The recorded file is left alone.
func TestLaunchBuildsTempConfigWhenEngineIsNotOpencode(t *testing.T) {
	r := newLaunchRig(t, 0, packaging.OpencodeVersion())
	recorded := r.creds_.OpencodeConfig
	before, err := os.ReadFile(recorded)
	if err != nil {
		t.Fatal(err)
	}
	r.creds_.Engine, r.creds_.OpencodeConfig = engineVibe, ""
	if err := saveCredentials(r.creds, r.creds_); err != nil {
		t.Fatal(err)
	}
	if err := launchOpencode(context.Background(), r.opts()); err != nil {
		t.Fatal(err)
	}
	rec := r.recorded(t)
	var cfgPath string
	for _, line := range strings.Split(rec, "\n") {
		cfgPath = strings.TrimPrefix(line, "OPENCODE_CONFIG=")
		if cfgPath != line {
			break
		}
	}
	if cfgPath == "" || cfgPath == "<unset>" || cfgPath == recorded {
		t.Fatalf("OPENCODE_CONFIG = %q, want a temporary file", cfgPath)
	}
	cfg, err := os.ReadFile(r.record + ".cfg")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"pystino"`, `"enabled_providers"`, `"@ai-sdk/openai-compatible"`, `"http://127.0.0.1:` + itPortStr(r.port) + `/v1"`} {
		if !strings.Contains(string(cfg), want) {
			t.Errorf("temporary config lacks %s:\n%s", want, cfg)
		}
	}
	var parsed struct {
		Provider map[string]struct {
			Models map[string]json.RawMessage `json:"models"`
		} `json:"provider"`
	}
	if err := json.Unmarshal(cfg, &parsed); err != nil || len(parsed.Provider["pystino"].Models) == 0 {
		t.Errorf("no discovered models in the temporary config (%v):\n%s", err, cfg)
	}
	if strings.Contains(string(cfg), r.creds_.ShimSecret) {
		t.Errorf("temporary config carries the long-lived proxy secret")
	}
	if _, err := os.Stat(cfgPath); !os.IsNotExist(err) {
		t.Errorf("temporary config still there after the launch: %v", err)
	}
	if after, _ := os.ReadFile(recorded); string(after) != string(before) {
		t.Errorf("enroll's opencode.json was modified")
	}
}

// The temporary config follows the policy: opencode's own providers (and so its free
// models) only where an opencode computer keeps them, never because Vibe's are kept; a
// computer paired with free models allowed keeps them.
func TestLaunchTempConfigProviders(t *testing.T) {
	for _, c := range []struct {
		name, engine string
		own, free    bool
		want         string // enabled_providers; "": the key is left out
	}{
		{name: "opencode, own providers", own: true},
		{name: "vibe, own providers", engine: engineVibe, own: true, want: "pystino"},
		{name: "vibe, gateway only", engine: engineVibe, want: "pystino"},
		{name: "paired with free models", engine: engineVibe, free: true, want: "pystino,opencode"},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newLaunchRig(t, 0, packaging.OpencodeVersion())
			r.creds_.Engine, r.creds_.OpencodeConfig = c.engine, ""
			if err := saveCredentials(r.creds, r.creds_); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(r.state, policyFileName)
			pol, err := policy.Load(path)
			if err != nil {
				t.Fatal(err)
			}
			pol.AllowEngineProviders, pol.AllowFreeModels = &c.own, c.free
			if err := policy.Save(path, pol); err != nil {
				t.Fatal(err)
			}
			if err := launchOpencode(context.Background(), r.opts()); err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(r.record + ".cfg")
			if err != nil {
				t.Fatal(err)
			}
			var cfg struct {
				Enabled []string `json:"enabled_providers"`
			}
			if err := json.Unmarshal(raw, &cfg); err != nil {
				t.Fatal(err)
			}
			if got := strings.Join(cfg.Enabled, ","); got != c.want {
				t.Errorf("enabled_providers = %q, want %q", got, c.want)
			}
		})
	}
}

// A recorded path that no longer exists is an accurate, distinct error, not a
// silent temporary config.
func TestLaunchRecordedConfigGone(t *testing.T) {
	r := newLaunchRig(t, 0, packaging.OpencodeVersion())
	r.creds_.OpencodeConfig = filepath.Join(t.TempDir(), "gone.json")
	if err := saveCredentials(r.creds, r.creds_); err != nil {
		t.Fatal(err)
	}
	err := launchOpencode(context.Background(), r.opts())
	if err == nil || !strings.Contains(err.Error(), "gone.json") || strings.Contains(err.Error(), "no opencode.json from enroll") {
		t.Fatalf("err = %v", err)
	}
}

func TestResolveOpencodeConfigNamesTheEngine(t *testing.T) {
	_, warn := resolveOpencodeConfig("", &credentials{Engine: engineVibe})
	if !strings.Contains(warn, "engine is vibe") || strings.Contains(warn, "enrolled before") {
		t.Errorf("warning = %q", warn)
	}
	_, err := refreshModels(context.Background(), &credentials{Engine: engineGoose}, nil)
	if err == nil || !strings.Contains(err.Error(), "engine is goose") || strings.Contains(err.Error(), "enrolled before") {
		t.Errorf("err = %v", err)
	}
}
