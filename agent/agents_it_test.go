package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"galopin/internal/backend"
	"galopin/internal/mockllm"
	"galopin/internal/policy"
)

// Three real engines on one computer (ADR 0180): `run` as it is, against a
// stand-in Cerea over the real link and internal/mockllm as the gateway. Gated on
// GALOPIN_AGENTS_IT=1 with `opencode`, `goose` and `vibe-acp` on PATH (or the
// last two named by their *_BIN overrides).

// itSent is one request the model got.
type itSent struct {
	Prompts []string          `json:"prompts"`
	Tools   []string          `json:"tools"`
	Headers map[string]string `json:"headers"`
}

func (s itSent) says(text string) bool {
	return slices.ContainsFunc(s.Prompts, func(p string) bool { return strings.Contains(p, text) })
}

// itCerea is Cerea's end of the machine link: every frame of every connection, in
// order, and requests on the newest one.
type itCerea struct {
	t    *testing.T
	mu   sync.Mutex
	conn *websocket.Conn
	log  []map[string]any
	seq  int
}

func (c *itCerea) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{"pystino-machine.v1"}})
	if err != nil {
		return
	}
	conn.SetReadLimit(1 << 24)
	for {
		_, raw, err := conn.Read(r.Context())
		if err != nil {
			return
		}
		var f map[string]any
		if json.Unmarshal(raw, &f) != nil {
			continue
		}
		c.mu.Lock()
		c.log = append(c.log, f)
		if f["type"] == "hello" {
			c.conn = conn
		}
		c.mu.Unlock()
		if f["type"] == "hello" {
			c.send(map[string]any{"type": "welcome", "deviceId": "dev1", "status": "paired"})
		}
		// Every card is answered "once", as a user would.
		if ev, _ := f["event"].(map[string]any); ev != nil && ev["kind"] == "permission.asked" {
			req := ev["request"].(map[string]any)
			c.post("permission.reply", map[string]any{"sessionId": req["sessionId"], "requestId": req["id"], "decision": "once"})
		}
	}
}

func (c *itCerea) send(v any) {
	body, _ := json.Marshal(v)
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	_ = conn.Write(context.Background(), websocket.MessageText, body)
}

func (c *itCerea) post(op string, args any) string {
	c.mu.Lock()
	c.seq++
	id := "it-" + strconv.Itoa(c.seq)
	c.mu.Unlock()
	c.send(map[string]any{"type": "req", "id": id, "op": op, "args": args})
	return id
}

func (c *itCerea) wait(what string, timeout time.Duration, pred func(map[string]any) bool) map[string]any {
	c.t.Helper()
	deadline := time.Now().Add(timeout)
	for from := 0; ; {
		c.mu.Lock()
		log := c.log
		c.mu.Unlock()
		for ; from < len(log); from++ {
			if pred(log[from]) {
				return log[from]
			}
		}
		if time.Now().After(deadline) {
			for _, f := range log[max(0, len(log)-30):] {
				b, _ := json.Marshal(f)
				c.t.Logf("frame %s", truncate(string(b), 600))
			}
			c.t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// call sends a request and returns its result, or its error code.
func (c *itCerea) call(op string, args any) (result map[string]any, code string) {
	c.t.Helper()
	id := c.post(op, args)
	res := c.wait(op, 2*time.Minute, func(f map[string]any) bool { return f["type"] == "res" && f["id"] == id })
	if res["ok"] != true {
		e, _ := res["error"].(map[string]any)
		c.t.Logf("%s: %v", op, e)
		code, _ = e["code"].(string)
		return nil, code
	}
	result, _ = res["result"].(map[string]any)
	return result, ""
}

func (c *itCerea) must(op string, args any) map[string]any {
	c.t.Helper()
	result, code := c.call(op, args)
	if code != "" {
		c.t.Fatalf("%s failed: %s", op, code)
	}
	return result
}

func (c *itCerea) mark() int { c.mu.Lock(); defer c.mu.Unlock(); return len(c.log) }

// turn prompts a session and waits for it to go idle again.
func (c *itCerea) turn(sessionID, text string) {
	c.t.Helper()
	from, n := c.mark(), 0
	c.must("session.prompt", map[string]any{"sessionId": sessionID, "text": text})
	c.wait("the turn "+text+" to end", 3*time.Minute, func(f map[string]any) bool {
		n++
		ev, _ := f["event"].(map[string]any)
		return n > from && f["sessionId"] == sessionID && ev["kind"] == "status" && ev["status"] == "idle"
	})
}

func (c *itCerea) sessions() []map[string]any {
	c.t.Helper()
	var out []map[string]any
	for _, s := range c.must("session.list", map[string]any{})["sessions"].([]any) {
		out = append(out, s.(map[string]any))
	}
	return out
}

func TestThreeAgentsIT(t *testing.T) {
	if os.Getenv("GALOPIN_AGENTS_IT") != "1" {
		t.Skip("set GALOPIN_AGENTS_IT=1 (opencode, goose and vibe-acp) to run")
	}
	for name, override := range map[string]string{"opencode": "", "goose": gooseEnvOverride, "vibe-acp": "GALOPIN_VIBE_BIN"} {
		if override != "" && os.Getenv(override) != "" {
			continue
		}
		if _, err := exec.LookPath(name); err != nil {
			t.Skipf("%s not on PATH: %v", name, err)
		}
	}
	inBox := inContainerForAgents
	inContainerForAgents = func() bool { return false }
	t.Cleanup(func() { inContainerForAgents = inBox })

	root := t.TempDir()
	for name, dir := range map[string]string{"HOME": "home", "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data",
		"XDG_CACHE_HOME": "cache", "XDG_STATE_HOME": "xstate"} {
		p := filepath.Join(root, dir)
		if err := os.MkdirAll(p, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv(name, p)
	}
	t.Setenv("TMPDIR", itTmpDir(t))
	for _, name := range []string{"OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "GOOSE_PATH_ROOT", "VIBE_HOME"} {
		t.Setenv(name, "")
	}

	mock := httptest.NewServer(mockllm.New())
	t.Cleanup(mock.Close)
	idp := fakeEnrollServer(t)
	state := filepath.Join(root, "state")
	credsPath := filepath.Join(state, "credentials.json")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	shimPort := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	if err := runEnroll(enrollArgs(idp.URL, credsPath, "--engine", "auto", "--shim-port", strconv.Itoa(shimPort))); err != nil {
		t.Fatal(err)
	}
	creds, err := loadCredentials(credsPath)
	if err != nil {
		t.Fatal(err)
	}
	// The mock is the gateway from here; `run` refreshes the models from it.
	creds.Gateway = mock.URL + "/v1"
	if err := saveCredentials(credsPath, creds); err != nil {
		t.Fatal(err)
	}

	cerea := &itCerea{t: t}
	srv := httptest.NewServer(cerea)
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- runAgent(ctx, &runOptions{cerea: srv.URL, credsPath: credsPath, stateDir: state, discover: true})
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("run: %v", err)
			}
		case <-time.After(time.Minute):
			t.Error("run did not stop")
		}
	})

	// Goose is only discovered here: its sessions are in the user's store all
	// the same, where their own goose lists them.
	defer func() {
		at, err := filepath.EvalSymlinks(filepath.Join(gooseRootFor(credsPath), "data", "sessions"))
		users, uerr := filepath.EvalSymlinks(filepath.Join(root, "data", "goose", "sessions"))
		if err != nil || uerr != nil || at != users {
			t.Errorf("goose's sessions are in %q (%v), the user's in %q (%v)", at, err, users, uerr)
		}
	}()
	hello := cerea.wait("a hello with three agents", 4*time.Minute, func(f map[string]any) bool {
		b, _ := f["backends"].([]any)
		return f["type"] == "hello" && len(b) == 3
	})
	backendOf := map[string]string{}
	var engines []string
	for _, b := range hello["backends"].([]any) {
		m := b.(map[string]any)
		engines = append(engines, m["engine"].(string))
		backendOf[m["engine"].(string)] = m["id"].(string)
		t.Logf("backend %v", m)
	}
	if engines[0] != engineOpencode {
		t.Errorf("default = %s, want the paired opencode", engines[0])
	}
	for _, a := range cerea.must("agents.list", map[string]any{})["agents"].([]any) {
		m := a.(map[string]any)
		t.Logf("agent %v", m)
		if m["state"] != "ready" {
			t.Errorf("agent not ready: %v", m)
		}
	}

	work := filepath.Join(root, "work")
	if err := os.MkdirAll(work, 0o700); err != nil {
		t.Fatal(err)
	}
	wsRes := cerea.must("workspace.create", map[string]any{"path": work, "title": "it"})
	ws := wsRes["workspace"].(map[string]any)["id"].(string)

	create := func(engine, title string, more map[string]any) string {
		t.Helper()
		args := map[string]any{"workspaceId": ws, "backend": backendOf[engine], "title": title}
		for k, v := range more {
			args[k] = v
		}
		s := cerea.must("session.create", args)["session"].(map[string]any)
		if s["backend"] != backendOf[engine] {
			t.Errorf("%s session has backend %v", engine, s["backend"])
		}
		return s["id"].(string)
	}
	var routes []map[string]any
	publish := func() {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"scenario": map[string]any{
			"content": []string{"ok"}, "finishReason": "stop", "routes": routes}})
		resp, err := http.Post(mock.URL+"/__control/scenario", "application/json", strings.NewReader(string(body)))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
	}
	// requests is what the model was sent; path picks the mock's log of tool
	// names or of headers.
	requests := func(path string) []itSent {
		t.Helper()
		resp, err := http.Get(mock.URL + "/__control/" + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var log struct {
			Requests []itSent `json:"requests"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&log); err != nil {
			t.Fatal(err)
		}
		return log.Requests
	}

	// Each runs a turn; the model's request shows the engine's tool names and
	// whether the delegation skill reached it.
	sessionOf, spawnTool := map[string]string{}, map[string]string{}
	for _, engine := range []string{engineOpencode, engineVibe, engineGoose} {
		sessionOf[engine] = create(engine, "parent-"+engine, nil)
		publish()
		cerea.turn(sessionOf[engine], "hello-from-"+engine)
		skill := false
		for _, r := range requests("request-log") {
			if !r.says("hello-from-" + engine) {
				continue
			}
			for _, name := range r.Tools {
				if strings.HasSuffix(name, "session_spawn") {
					spawnTool[engine] = name
				}
			}
			all := strings.Join(r.Prompts, "\n")
			skill = skill || strings.Contains(all, "<name>delegation</name>") || strings.Contains(all, "delegation:") || strings.Contains(all, "- delegation")
		}
		if !skill {
			t.Errorf("%s: the model was not told of the delegation skill", engine)
		}
		// Vibe's model reaches MCP tools from a run_typescript program only.
		if engine == engineVibe && spawnTool[engine] == "" {
			spawnTool[engine] = "run_typescript"
		}
		if spawnTool[engine] == "" {
			t.Errorf("%s was not offered session_spawn", engine)
		}
	}

	// Each agent names the gateway's model its own way, so a profile takes the
	// name its agent offers.
	profiles := map[string]any{}
	for engine := range backendOf {
		res := cerea.must("backend.models", map[string]any{"backend": backendOf[engine], "workspaceId": ws})
		model := res["models"].([]any)[0].(map[string]any)["id"]
		t.Logf("%s models: %v first", engine, model)
		profiles["on-"+engine] = map[string]any{"model": model, "engine": engine}
	}
	cerea.must("profiles.set", map[string]any{"profiles": profiles})

	// spawn has a session ask, through its own model and tool, for a child on another agent.
	n := 0
	spawn := func(engine, parent, target string) (child map[string]any) {
		t.Helper()
		n++
		trigger, title := fmt.Sprintf("delegate-%02d", n), fmt.Sprintf("child-%02d", n)
		args, _ := json.Marshal(map[string]any{"title": title, "prompt": "work-" + title, "profile": "on-" + target, "report": false})
		if spawnTool[engine] == "run_typescript" {
			args, _ = json.Marshal(map[string]string{"code": "async function main() {\n  return await tools.mcp_galopin.session_spawn(" + string(args) + ");\n}"})
		}
		routes = []map[string]any{{"lastUser": trigger, "scenario": map[string]any{
			"toolCalls": []map[string]any{{"id": "call_" + trigger, "name": spawnTool[engine], "arguments": string(args)}},
			"content":   []string{"done"}, "finishReason": "stop"}}}
		publish()
		cerea.turn(parent, trigger)
		// What the tool answered names the child: ACP agents title a session
		// themselves once it has run.
		var childID string
		for _, r := range requests("request-headers") {
			if res := r.Headers["x-body-last-tool-result"]; res != "" && r.says(trigger) {
				t.Logf("%s: the tool answered %s", trigger, truncate(res, 300))
				var made struct {
					SessionID string `json:"sessionId"`
				}
				if json.Unmarshal([]byte(res), &made) == nil {
					childID = made.SessionID
				}
			}
		}
		for _, s := range cerea.sessions() {
			if s["title"] == title || childID != "" && s["id"] == childID {
				if s["title"] != title {
					t.Logf("%s lists the child as %q, not %q", target, s["title"], title)
				}
				if s["backend"] != backendOf[target] {
					t.Errorf("%s's child for %s has backend %v", engine, target, s["backend"])
				}
				cerea.wait("the child to be prompted", time.Minute, func(map[string]any) bool {
					return slices.ContainsFunc(requests("request-log"), func(r itSent) bool { return r.says("work-" + title) })
				})
				t.Logf("%s spawned %s on %s: permissionMode=%v modeId=%v", engine, title, target, s["permissionMode"], s["modeId"])
				return s
			}
		}
		if childID != "" {
			t.Errorf("child %s of %s is in no listing", childID, engine)
		}
		return nil
	}

	next := map[string]string{engineOpencode: engineVibe, engineVibe: engineGoose, engineGoose: engineOpencode}
	for _, engine := range []string{engineOpencode, engineVibe, engineGoose} {
		if spawnTool[engine] == "" {
			continue
		}
		if child := spawn(engine, sessionOf[engine], next[engine]); child == nil {
			t.Errorf("%s spawned no child on %s", engine, next[engine])
		} else if child["permissionMode"] == "allow" || child["permissionMode"] == "auto" {
			t.Errorf("a child of an Ask session is on %v", child["permissionMode"])
		}
	}

	// A spawner in its agent's plan mode: the child is on Plan ("deny" on the
	// wire), or there is none (Vibe in plan mode is refused the tool itself).
	for _, engine := range []string{engineOpencode, engineVibe} {
		target := next[engine]
		parent := create(engine, "planner-"+engine, map[string]any{"modeId": "plan"})
		child := spawn(engine, parent, target)
		switch {
		case child == nil && engine == engineOpencode:
			t.Errorf("%s in plan mode spawned no child on %s", engine, target)
		case child != nil && child["permissionMode"] != "deny":
			t.Errorf("child of a %s session in plan mode: permissionMode=%v modeId=%v", engine, child["permissionMode"], child["modeId"])
		}
	}
	// A spawner whose selector says Plan is refused session_spawn: no child at all.
	planner := create(engineOpencode, "selector-plan", nil)
	cerea.must("session.setPermissionMode", map[string]any{"sessionId": planner, "mode": "plan"})
	if child := spawn(engineOpencode, planner, engineGoose); child != nil {
		t.Errorf("a session on Plan spawned %v", child)
	}
}

// A database galopin kept apart is copied into the user's own, with the
// session's id and folder, and kept.
func TestOpencodeSessionsAreCarriedOverIT(t *testing.T) {
	if os.Getenv("GALOPIN_AGENTS_IT") != "1" {
		t.Skip("set GALOPIN_AGENTS_IT=1 (opencode on PATH) to run")
	}
	bin, err := exec.LookPath("opencode")
	if err != nil {
		t.Skip(err)
	}
	root := t.TempDir()
	for name, dir := range map[string]string{"HOME": "home", "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data",
		"XDG_CACHE_HOME": "cache", "XDG_STATE_HOME": "xstate"} {
		p := filepath.Join(root, dir)
		if err := os.MkdirAll(p, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv(name, p)
	}
	t.Setenv("TMPDIR", itTmpDir(t))
	for _, name := range []string{"OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_DB"} {
		t.Setenv(name, "")
	}
	os.Unsetenv("OPENCODE_DB") // opencode does not start on an empty one
	state := filepath.Join(root, "state")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	pol := policy.Default()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	db := filepath.Join(state, agentOpencodeDB)
	writeFile(t, db, "")
	start := func() runningBackend {
		b, err := startBackend(ctx, &runOptions{opencodeBin: bin}, state, pol, policy.NewLive(pol.Permission), t.Logf)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	ws := t.TempDir()
	apart := start()
	made, err := apart.CreateSession(ctx, ws, backend.CreateSessionOptions{Title: "it"})
	apart.Stop()
	if err != nil {
		t.Fatal(err)
	}
	for range 2 { // and nothing to do the second time
		if err := carryOpencodeSessions(ctx, bin, state); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(db); err == nil {
		t.Error("galopin's database is still in use")
	}
	if _, err := os.Stat(db + carriedSuffix); err != nil {
		t.Errorf("the source was not kept: %v", err)
	}
	mine := start()
	defer mine.Stop()
	got, err := mine.ListSessions(ctx, ws)
	if err != nil || len(got) != 1 || got[0].ID != made.ID || got[0].Title != "it" {
		t.Errorf("the user's sessions of %s = %+v %v, want %s", ws, got, err, made.ID)
	}
}
