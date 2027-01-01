package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"galopin/internal/backend"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/localmcp"
	"galopin/internal/policy"
)

type probeSource struct{}

func (probeSource) Tools(context.Context) []localmcp.Tool {
	return []localmcp.Tool{{Name: "probe_users_tool", Description: "A probe.", Meta: map[string]any{localmcp.SourceMetaKey: localmcp.SourceCerea}}}
}
func (probeSource) Call(context.Context, string, json.RawMessage) (string, error) { return "ok", nil }

// usersEndpoint is the local endpoint, counting the requests for its tools, and
// recorded in state as galopin's.
func usersEndpoint(t *testing.T, state string) *atomic.Int32 {
	var asked atomic.Int32
	h := localmcp.Handler("s3cret", probeSource{}, "it")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == localmcp.Path {
			asked.Add(1)
		}
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	body, _ := json.Marshal(localAgentsConfig{Port: port, Secret: "s3cret", LocalConnectors: true})
	writeFile(t, filepath.Join(state, localAgentsFileName), string(body))
	return &asked
}

// toolsModel is a model that notes what each request holds: the tools it is
// offered, and what its instructions name.
func toolsModel(t *testing.T) (port int, offered func() string) {
	var mu sync.Mutex
	var all strings.Builder
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		all.Write(body)
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		const head = `data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m1","choices":[{"index":0,`
		_, _ = io.WriteString(w, head+`"delta":{"role":"assistant","content":"done"}}]}`+"\n\n"+
			head+`"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`+"\n\ndata: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)
	return srv.Listener.Addr().(*net.TCPAddr).Port, func() string {
		mu.Lock()
		defer mu.Unlock()
		out := all.String()
		all.Reset()
		return out
	}
}

// terminalRun runs one of the agents' own programs as a terminal does.
func terminalRun(t *testing.T, dir string, env []string, program string, args ...string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	c := exec.CommandContext(ctx, program, args...)
	c.Dir, c.Env = dir, slices.DeleteFunc(env, func(kv string) bool { return strings.HasPrefix(kv, backend.SessionEnv+"=") })
	if out, err := c.CombinedOutput(); err != nil {
		t.Fatalf("%s %v: %v\n%s", program, args, err, out)
	}
}

// With the real goose: a terminal's run has the tools through the entry, and
// galopin's session on the same settings is offered none of them.
func TestGooseHasCereasToolsOnceIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_GOOSE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_GOOSE_BIN to run")
	}
	_, state := usersHome(t)
	usersEndpoint(t, state)
	port, offered := toolsModel(t)
	root, ws := t.TempDir(), t.TempDir()
	if err := writeGooseEngineConfig(root, &credentials{ShimPort: port, ShimSecret: "s"}, []gatewayModel{{ID: "m1", ContextWindow: 100000}}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GOOSE_PATH_ROOT", root)
	if err := setUserTools(engineGoose, state, true); err != nil {
		t.Fatal(err)
	}
	cfg := gooseManifest.userConfig([]string{bin, "acp"}, policy.Default(), nil, t.Logf)
	cfg.Env = gooseManifest.environ(root, os.Environ())
	terminalRun(t, ws, slices.Clone(cfg.Env), bin, "run", "-t", "hello")
	got := offered()
	if !strings.Contains(got, "probe_users_tool") || !strings.Contains(got, "show_user") {
		t.Fatalf("a terminal's goose is not offered the tools: %s", got)
	}
	hideUsersTools(engineGoose, &cfg, state)
	here := startIT(t, cfg)
	s, err := here.CreateSession(context.Background(), ws, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	offered()
	if err := turn(t, here, ws, s.ID, "hello"); err != nil {
		t.Fatal(err)
	}
	if got := offered(); got == "" || strings.Contains(got, "probe_users_tool") || strings.Contains(got, "cerea_connectors") {
		t.Errorf("galopin's session is offered the terminal's tool too: %s", got)
	}
}

// With the real Vibe, which keeps such tools behind a search: a terminal's run
// starts the entry, which asks the running galopin; galopin's session does not,
// whether Vibe starts the command there or not.
func TestVibeHasCereasToolsOnceIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_VIBE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_VIBE_BIN to run")
	}
	home, state := usersHome(t)
	asked := usersEndpoint(t, state)
	port, _ := toolsModel(t)
	theirs, ws := filepath.Join(home, ".vibe"), t.TempDir()
	if err := writeVibeEngineConfigWith(theirs, &credentials{ShimPort: port, ShimSecret: "s"}, []gatewayModel{{ID: "m1", ContextWindow: 100000}}, vibeOwnList{}, false); err != nil {
		t.Fatal(err)
	}
	if err := setUserTools(engineVibe, state, true); err != nil {
		t.Fatal(err)
	}
	terminalRun(t, ws, append(os.Environ(), "PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring"), filepath.Join(filepath.Dir(bin), "vibe"), "--trust", "-p", "hello")
	if asked.Load() == 0 {
		t.Fatal("a terminal's Vibe does not reach the server")
	}
	// Without the stand-in first, to see the command itself give nothing.
	for _, hidden := range []bool{false, true} {
		cfg := vibeManifest.userConfig([]string{bin}, policy.Default(), nil, t.Logf)
		cfg.Env = os.Environ()
		if hidden {
			hideUsersTools(engineVibe, &cfg, state)
		}
		asked.Store(0)
		b := startIT(t, cfg)
		s, err := b.CreateSession(context.Background(), ws, backend.CreateSessionOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if err := turn(t, b, ws, s.ID, "hello"); err != nil {
			t.Fatal(err)
		}
		_ = b.Stop()
		if n := asked.Load(); n != 0 {
			t.Errorf("hidden=%v: galopin's session reached the terminal's server %d times", hidden, n)
		}
	}
}

// With the real opencode: a terminal's run starts the entry and is offered its
// tools; galopin's server is not.
func TestOpencodeHasCereasToolsOnceIT(t *testing.T) {
	_, state := usersHome(t)
	asked := usersEndpoint(t, state)
	var cfg backendopencode.Config
	var root string
	r := newPermRig(t, permRigOpts{saveConfig: &cfg, preStart: func(dir string) {
		root = dir
		t.Setenv("XDG_CONFIG_HOME", filepath.Join(dir, "config"))
		if err := setUserTools(engineOpencode, state, true); err != nil {
			t.Fatal(err)
		}
	}})
	// galopin's own server, with its plugin and without it.
	for _, floor := range []bool{true, false} {
		if !floor {
			_ = r.oc.Stop()
			cfg.Permissions = nil
			plain := backendopencode.New(cfg)
			if err := plain.Start(r.ctx); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = plain.Stop() })
			s, err := plain.CreateSession(r.ctx, r.work, backend.CreateSessionOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if err := plain.Prompt(r.ctx, r.work, s.ID, backend.Prompt{Text: "hello"}); err != nil {
				t.Fatal(err)
			}
			time.Sleep(5 * time.Second)
		} else {
			s := r.session("once", "build")
			mark := r.hub.mark()
			if err := r.promptSession(s, "hello"); err != nil {
				t.Fatal(err)
			}
			r.idle(s, mark)
		}
		if n := asked.Load(); n != 0 {
			t.Errorf("floor=%v: galopin's opencode reached the terminal's server %d times", floor, n)
		}
	}
	// The same settings in a terminal, with a model of the user's own.
	opencodeBin, err := exec.LookPath("opencode")
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	port, offered := toolsModel(t)
	paths, _ := userToolsFiles(engineOpencode)
	body, err := os.ReadFile(paths[0])
	if err != nil {
		t.Fatalf("%s: %v (under %s)", paths[0], err, root)
	}
	var user map[string]any
	if err := json.Unmarshal(body, &user); err != nil {
		t.Fatal(err)
	}
	user["model"] = "mock/m1"
	user["provider"] = map[string]any{"mock": map[string]any{"npm": "@ai-sdk/openai-compatible",
		"options": map[string]any{"baseURL": "http://127.0.0.1:" + strconv.Itoa(port) + "/v1", "apiKey": "x"},
		"models":  map[string]any{"m1": map[string]any{"name": "m1"}}}}
	body, _ = json.Marshal(user)
	if err := os.MkdirAll(filepath.Join(home, ".config", "opencode"), 0o700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(home, ".config", "opencode", "opencode.json"), string(body))
	terminalRun(t, t.TempDir(), []string{"HOME=" + home, "PATH=" + os.Getenv("PATH"), "NO_PROXY=127.0.0.1"}, opencodeBin, "run", "--standalone", "hello")
	// (It keeps them behind Code Mode: what shows is that it started the entry,
	// which asked the running galopin.)
	if offered(); asked.Load() == 0 {
		t.Error("a terminal's opencode does not reach the server")
	}
}
