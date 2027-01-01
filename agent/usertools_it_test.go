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
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/localmcp"
	"galopin/internal/policy"
)

type probeSource struct{}

func (probeSource) Tools(context.Context) []localmcp.Tool {
	return []localmcp.Tool{{Name: "probe_users_tool", Description: "A probe."}}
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

// toolsModel is a model that notes the tools each request offers it.
func toolsModel(t *testing.T) (port int, offered func() string) {
	var mu sync.Mutex
	var all strings.Builder
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var req struct {
			Tools []any `json:"tools"`
		}
		_ = json.Unmarshal(body, &req)
		tools, _ := json.Marshal(req.Tools)
		mu.Lock()
		all.Write(tools)
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		const head = `data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m1","choices":[{"index":0,`
		_, _ = io.WriteString(w, head+`"delta":{"role":"assistant","content":"done"}}]}`+"\n\n"+
			head+`"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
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

// With the real goose: a terminal's run has the tools, galopin's session on the
// user's settings does not get them from there.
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
	c := exec.Command(bin, "run", "-t", "hello")
	c.Dir, c.Env = ws, cfg.Env
	if out, err := c.CombinedOutput(); err != nil {
		t.Fatalf("goose run: %v\n%s", err, out)
	}
	if got := offered(); !strings.Contains(got, "probe_users_tool") {
		t.Fatalf("a terminal's goose is not offered the tool: %s", got)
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
	if got := offered(); got == "" || strings.Contains(got, "probe_users_tool") {
		t.Errorf("galopin's session is offered the terminal's tool too: %s", got)
	}
}

// With the real vibe-acp, which keeps such tools behind a search: the server of
// the user's settings is asked by a terminal's and not by galopin's session.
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
	session := func(cfg backendacp.Config) int32 {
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
		return asked.Load()
	}
	config := func() backendacp.Config {
		cfg := vibeManifest.userConfig([]string{bin}, policy.Default(), nil, t.Logf)
		cfg.Env = os.Environ()
		return cfg
	}
	if n := session(config()); n == 0 {
		t.Fatal("a terminal's Vibe does not ask the server")
	}
	cfg := config()
	hideUsersTools(engineVibe, &cfg, state)
	// The stand-in is the same server's tool-less path, which is not counted.
	if n := session(cfg); n != 0 {
		t.Errorf("galopin's session asked the terminal's server %d times", n)
	}
}

// With the real opencode: its floor plugin leaves the server of the user's
// settings off in galopin's.
func TestOpencodeHasCereasToolsOnceIT(t *testing.T) {
	_, state := usersHome(t)
	asked := usersEndpoint(t, state)
	var cfg backendopencode.Config
	r := newPermRig(t, permRigOpts{saveConfig: &cfg, preStart: func(root string) {
		t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "config"))
		if err := setUserTools(engineOpencode, state, true); err != nil {
			t.Fatal(err)
		}
	}})
	s := r.session("once", "build")
	mark := r.hub.mark()
	if err := r.promptSession(s, "hello"); err != nil {
		t.Fatal(err)
	}
	r.idle(s, mark)
	if n := asked.Load(); n != 0 {
		t.Errorf("galopin's opencode asked the terminal's server %d times", n)
	}
	// The same settings without galopin's plugin, as in a terminal.
	_ = r.oc.Stop()
	cfg.Permissions = nil
	plain := backendopencode.New(cfg)
	if err := plain.Start(r.ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = plain.Stop() })
	if err := plain.Prompt(r.ctx, r.work, s.ID, backend.Prompt{Text: "hello"}); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(20 * time.Second); asked.Load() == 0; time.Sleep(200 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("without the plugin the server is not asked either")
		}
	}
}
