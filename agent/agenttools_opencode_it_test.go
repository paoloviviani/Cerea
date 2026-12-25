package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"galopin/internal/backend"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/permrules"
	"galopin/internal/policy"
	"galopin/internal/sessions"
	"galopin/internal/workspaces"
)

// The agent-coordination tools against a real, pinned opencode (the M-round
// bar: every gate proven live). One opencode + one mock LLM serve every
// subtest; each drives a real tool call through opencode's custom-tool path,
// galopin's loopback relay and galopin's own approval. Gated behind
// GALOPIN_OPENCODE_IT=1.

// itHub is the one reader of the materializer's event stream: it logs every
// envelope for polling and answers galopin's own approvals through the real
// permission.reply op, per the current policy.
type itHub struct {
	t  *testing.T
	mc *machine

	mu      sync.Mutex
	log     []sessions.Envelope
	approve func(req *backend.PermissionRequest) string // "once" | "reject" | "" (leave pending)
}

func (h *itHub) run(mat *sessions.Materializer) {
	for env := range mat.Events() {
		h.mu.Lock()
		h.log = append(h.log, env)
		approve := h.approve
		h.mu.Unlock()
		h.mc.observeEvent(env) // report-back, as forwardEvents does
		if env.Event.Kind == backend.EventPermissionAsked && env.Event.Request != nil && approve != nil {
			if d := approve(env.Event.Request); d != "" {
				req := env.Event.Request
				go func() {
					raw, _ := json.Marshal(map[string]any{"sessionId": req.SessionID, "requestId": req.ID, "decision": d})
					if _, operr := h.mc.Handle(context.Background(), "permission.reply", raw); operr != nil {
						h.t.Errorf("permission.reply: %+v", operr)
					}
				}()
			}
		}
	}
}

func (h *itHub) setApprove(f func(req *backend.PermissionRequest) string) {
	h.mu.Lock()
	h.approve = f
	h.mu.Unlock()
}

func (h *itHub) mark() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.log)
}

func (h *itHub) since(mark int) []sessions.Envelope {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]sessions.Envelope(nil), h.log[mark:]...)
}

// wait polls the log after mark for an envelope satisfying pred.
func (h *itHub) wait(t *testing.T, mark int, timeout time.Duration, what string, pred func(sessions.Envelope) bool) sessions.Envelope {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		for _, env := range h.since(mark) {
			if pred(env) {
				return env
			}
		}
		if time.Now().After(deadline) {
			for _, env := range h.since(mark) {
				ev := env.Event
				switch {
				case ev.Part != nil && ev.Part.Type == backend.PartTool:
					t.Logf("  seen: %s part tool=%s status=%s err=%q out=%q", env.SessionID, ev.Part.Tool, ev.Part.ToolStatus, ev.Part.ToolError, truncate(ev.Part.Output, 80))
				default:
					t.Logf("  seen: %s %s %s part=%+v msg=%+v", env.SessionID, ev.Kind, ev.Status, ev.Part, ev.Message)
				}
			}
			t.Fatalf("timed out after %s waiting for %s", timeout, what)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// toolDone waits for the named tool's part in sessionID to finish and returns it.
func (h *itHub) toolDone(t *testing.T, mark int, sessionID, tool string) backend.Part {
	t.Helper()
	env := h.wait(t, mark, 90*time.Second, tool+" to finish in "+sessionID, func(e sessions.Envelope) bool {
		p := e.Event.Part
		return e.SessionID == sessionID && e.Event.Kind == backend.EventPart && p != nil && p.Tool == tool &&
			(p.ToolStatus == backend.ToolCompleted || p.ToolStatus == backend.ToolFailed)
	})
	return *env.Event.Part
}

func (h *itHub) asks(mark int, sessionID string) []backend.PermissionRequest {
	var out []backend.PermissionRequest
	for _, env := range h.since(mark) {
		if env.SessionID == sessionID && env.Event.Kind == backend.EventPermissionAsked && env.Event.Request != nil {
			out = append(out, *env.Event.Request)
		}
	}
	return out
}

func (h *itHub) waitIdle(t *testing.T, mark int, sessionID string) {
	t.Helper()
	h.wait(t, mark, 90*time.Second, sessionID+" to go idle", func(e sessions.Envelope) bool {
		return e.SessionID == sessionID && e.Event.Kind == backend.EventStatus && e.Event.Status == backend.StatusIdle
	})
}

// itClock is the machine's injectable clock: real time plus an offset the
// test advances, so windows and grace periods can be crossed without waiting.
type itClock struct{ offset atomic.Int64 }

func (c *itClock) now() time.Time          { return time.Now().Add(time.Duration(c.offset.Load())) }
func (c *itClock) advance(d time.Duration) { c.offset.Add(int64(d)) }

func TestAgentToolsIntegration(t *testing.T) {
	if !itEnabled("GALOPIN_OPENCODE_IT", "PYSTINO_AGENT_OPENCODE_IT") {
		t.Skip("set GALOPIN_OPENCODE_IT=1 to run (spawns real opencode + a mock LLM)")
	}
	if _, err := exec.LookPath("opencode"); err != nil {
		t.Skipf("opencode not on PATH: %v", err)
	}
	if out, err := exec.Command("opencode", "--version").CombinedOutput(); err == nil {
		t.Logf("installed opencode: %s", strings.TrimSpace(string(out)))
	}

	mockOrigin := startMockLLM(t)
	root := t.TempDir()
	dirs := map[string]string{}
	for _, n := range []string{"home", "config", "data", "cache", "work1", "work2", "state"} {
		dirs[n] = filepath.Join(root, n)
		if err := os.MkdirAll(dirs[n], 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cfg := map[string]any{
		"$schema": "https://opencode.ai/config.json",
		"provider": map[string]any{"pystino": map[string]any{
			"npm": "@ai-sdk/openai-compatible", "name": "Pystino Mock",
			"options": map[string]any{"baseURL": mockOrigin + "/v1", "apiKey": "test-secret"},
			"models":  map[string]any{"mock-model": map[string]any{"name": "Mock Model", "limit": map[string]any{"context": 100000, "output": 8000}}},
		}},
		"enabled_providers": []string{"pystino"},
	}
	body, _ := json.MarshalIndent(cfg, "", "  ")
	configPath := filepath.Join(root, "opencode.json")
	if err := os.WriteFile(configPath, body, 0o644); err != nil {
		t.Fatal(err)
	}
	env := []string{
		"HOME=" + dirs["home"], "XDG_CONFIG_HOME=" + dirs["config"], "XDG_DATA_HOME=" + dirs["data"],
		"XDG_CACHE_HOME=" + dirs["cache"], "TMPDIR=" + itTmpDir(t), "PATH=" + os.Getenv("PATH"),
	}
	// The machine's own rules for the two coordination tools, changed between
	// subtests: the rules are what decides whether a spawn or a send needs a
	// card (PROTOCOL.md §6 "Permissions"), and each session gets them when it is
	// created or next prompted.
	var rulesMu sync.Mutex
	// ADR 0109: the machine has no own rules. What a rule used to say is said
	// per session: an allow is the coordination grant every session created
	// while it is set gets, a deny is the owner's local deny of the agents class.
	var machineRules map[string]permrules.Action
	setMachineRules := func(m map[string]permrules.Action) {
		rulesMu.Lock()
		machineRules = m
		rulesMu.Unlock()
	}
	// The machine's ceiling, changed by the coordination-grant subtests.
	var machineCeiling map[string]permrules.Action
	// machineLayers is called with rulesMu held.
	machineLayers := func() permrules.Layers {
		l := permrules.Layers{Ceiling: permrules.Ceiling{Max: machineCeiling}}
		for _, m := range []map[string]permrules.Action{machineRules, machineCeiling} {
			for _, a := range m {
				if a == permrules.Deny {
					l.Deny = []string{"agents"}
				}
			}
		}
		return l
	}
	setMachineCeiling := func(m map[string]permrules.Action) {
		rulesMu.Lock()
		machineCeiling = m
		rulesMu.Unlock()
	}
	oc := backendopencode.New(backendopencode.Config{
		BackgroundSubagents: true,
		ConfigPath:          configPath, Env: env, StateDir: dirs["state"],
		OverlayPath:    filepath.Join(dirs["state"], "opencode-overlay.json"),
		ToolsDir:       filepath.Join(dirs["state"], "opencode-tools"),
		StartupTimeout: 90 * time.Second, Logf: t.Logf,
		Permissions: func() permrules.Layers {
			rulesMu.Lock()
			defer rulesMu.Unlock()
			return machineLayers()
		},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
	defer cancel()
	if err := oc.Start(ctx); err != nil {
		t.Fatalf("starting opencode: %v", err)
	}
	t.Cleanup(func() { _ = oc.Stop() })

	pol := policy.Default()
	mat := sessions.New(oc, pol)
	if err := mat.Start(ctx); err != nil {
		t.Fatal(err)
	}
	reg, err := workspaces.Load(filepath.Join(dirs["state"], "workspaces.json"))
	if err != nil {
		t.Fatal(err)
	}
	ws1, err := reg.Create("ws-one", dirs["work1"], nil)
	if err != nil {
		t.Fatal(err)
	}
	ws2, err := reg.Create("ws-two", dirs["work2"], nil)
	if err != nil {
		t.Fatal(err)
	}
	mc := newMachine(reg, oc, mat, pol)
	mc.layersFn = func() permrules.Layers {
		rulesMu.Lock()
		defer rulesMu.Unlock()
		return machineLayers()
	}
	audit, err := newAuditLogger(dirs["state"])
	if err != nil {
		t.Fatal(err)
	}
	mc.AttachAudit(audit)
	mc.AttachReportState(dirs["state"])
	if mc.agentTools == nil {
		t.Fatal("the agent tools were not installed on an opencode backend with a ToolsDir")
	}
	clock := &itClock{}
	mc.agentTools.now = clock.now
	hub := &itHub{t: t, mc: mc}
	go hub.run(mat)

	// Scenario routes accumulate: one per trigger token, matched against a
	// request's whole message JSON (the prompt, and a tool call's arguments).
	// The mock takes the FIRST route matching anywhere in a request's history,
	// so a session that is prompted repeatedly must see its newest trigger
	// first: trigger routes are prepended (register them in the order a
	// session uses them), slow routes sit at the tail.
	var routes, tail []map[string]any
	var callSeq int
	route := func(contains, tool, args string) {
		callSeq++
		r := map[string]any{"contains": contains, "scenario": map[string]any{
			"toolCalls":    []map[string]any{{"id": fmt.Sprintf("call_it_%d", callSeq), "name": tool, "arguments": args}},
			"content":      []string{"done"},
			"chunkDelayMs": 5, "finishReason": "stop",
		}}
		routes = append([]map[string]any{r}, routes...)
	}
	slowRoute := func(contains string) {
		tail = append(tail, map[string]any{"contains": contains, "scenario": map[string]any{
			"content": []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j"}, "chunkDelayMs": 400, "finishReason": "stop",
		}})
	}
	// textRoute answers with plain text, for a session whose history still
	// holds an earlier trigger and which must not act on it again.
	textRoute := func(contains string) {
		routes = append([]map[string]any{{"contains": contains, "scenario": map[string]any{
			"content": []string{"ok"}, "chunkDelayMs": 5, "finishReason": "stop",
		}}}, routes...)
	}
	publish := func() {
		all := append(append([]map[string]any{}, routes...), tail...)
		setMockScenario(t, mockOrigin, map[string]any{"content": []string{"ok"}, "chunkDelayMs": 5, "finishReason": "stop", "routes": all})
	}
	// settle waits for a session that has started a turn to finish it. It
	// takes the calling subtest's own t: a Fatalf on the parent test's t
	// would abort the whole run and hide which subtest actually failed.
	settle := func(st *testing.T, sessionID string) {
		st.Helper()
		hub.wait(st, 0, 60*time.Second, sessionID+" to have run", func(e sessions.Envelope) bool {
			return e.SessionID == sessionID && e.Event.Kind == backend.EventStatus && e.Event.Status == backend.StatusBusy
		})
		deadline := time.Now().Add(90 * time.Second)
		for {
			if stt, _ := mat.Status(sessionID); stt == backend.StatusIdle {
				return
			}
			if time.Now().After(deadline) {
				st.Fatalf("%s never finished its turn", sessionID)
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
	spawnArgs := func(title, prompt, mode string) string {
		// report:false: the mock re-matches a caller's trigger on every later
		// turn, so a delivered report would start the same spawn again. The
		// report-back subtest below asks for reports explicitly.
		return mustJSON2(map[string]any{"title": title, "prompt": prompt, "mode": mode, "report": false})
	}
	// allowTools sets the explicit allows on a root session: one blanket
	// exception per coordination key (what a saved "always" or an explicit allow
	// is now), replacing any it had. There is no per-session grant any more.
	allowTools := func(dir, sessionID string, keys []string) error {
		for _, ex := range oc.Exceptions(sessionID) {
			if permrules.IsCoordinationKey(ex.Permission) {
				if _, err := oc.RemoveException(ctx, dir, sessionID, ex.ID); err != nil {
					return err
				}
			}
		}
		for _, k := range keys {
			if _, err := oc.AddException(ctx, dir, sessionID, permrules.Exception{ID: "ex_it_" + k, Permission: k, Patterns: []string{"*"}}); err != nil {
				return err
			}
		}
		return nil
	}
	newSession := func(ws workspaces.Workspace, title, mode string) backend.Session {
		t.Helper()
		s, err := oc.CreateSession(ctx, ws.Path, backend.CreateSessionOptions{Title: title, ModeID: mode})
		if err != nil {
			t.Fatal(err)
		}
		mc.trackSession(ws, s)
		rulesMu.Lock()
		var grant []string
		for k, a := range machineRules {
			if a == permrules.Allow && permrules.IsCoordinationKey(k) {
				grant = append(grant, k)
			}
		}
		rulesMu.Unlock()
		if len(grant) > 0 {
			if err := allowTools(ws.Path, s.ID, grant); err != nil {
				t.Fatal(err)
			}
		}
		return s
	}
	prompt := func(s backend.Session, ws workspaces.Workspace, text string) {
		t.Helper()
		if err := oc.Prompt(ctx, ws.Path, s.ID, backend.Prompt{Text: text}); err != nil {
			t.Fatal(err)
		}
	}
	getSession := func(id string) backend.Session {
		t.Helper()
		res, operr := mc.Handle(ctx, "session.get", mustJSONArgs(t, map[string]any{"sessionId": id}))
		if operr != nil {
			t.Fatalf("session.get %s: %+v", id, operr)
		}
		return res.(map[string]any)["session"].(backend.Session)
	}
	allTitled := func(title string) []backend.Session {
		var out []backend.Session
		for _, w := range reg.List(false) {
			list, err := oc.ListSessions(ctx, w.Path)
			if err != nil {
				t.Fatal(err)
			}
			for _, s := range list {
				if s.Title == title {
					out = append(out, s)
				}
			}
		}
		return out
	}
	approveAll := func(req *backend.PermissionRequest) string { return "once" }
	rejectAll := func(req *backend.PermissionRequest) string { return "reject" }
	mockPrompts := func() string {
		resp, err := http.Get(mockOrigin + "/__control/requests")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		var parsed struct {
			Requests [][]string `json:"requests"`
		}
		_ = json.Unmarshal(raw, &parsed)
		return strings.Join(flatten(parsed.Requests), "\n")
	}
	auditRows := func() []map[string]any {
		raw, _ := os.ReadFile(filepath.Join(dirs["state"], "audit.log"))
		var rows []map[string]any
		for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
			var m map[string]any
			if json.Unmarshal([]byte(l), &m) == nil && m["action"] == "agent_tool" {
				rows = append(rows, m)
			}
		}
		return rows
	}

	t.Run("capabilities and installed tool files", func(t *testing.T) {
		caps := oc.Capabilities()
		if !caps.AgentTools || !caps.Steer {
			t.Fatalf("capabilities = %+v, want agentTools and steer", caps)
		}
		plugin, err := os.ReadFile(filepath.Join(dirs["state"], "opencode-tools", "plugins", "galopin-tools", "index.js"))
		if err != nil {
			t.Fatalf("tools plugin: %v", err)
		}
		for _, name := range []string{"session_list", "session_read", "session_spawn", "session_send"} {
			if !strings.Contains(string(plugin), `name: "`+name+`"`) {
				t.Errorf("tool %s is not registered by the plugin", name)
			}
		}
		if _, err := os.Stat(filepath.Join(dirs["state"], "opencode-tools", "skills", "delegation", "SKILL.md")); err != nil {
			t.Errorf("delegation skill: %v", err)
		}
	})

	t.Run("spawn: approved by a card, marked, unprivileged", func(t *testing.T) {
		hub.setApprove(approveAll)
		caller := newSession(ws1, "it-caller-a", "")
		route("trigger-spawn-a", "session_spawn", spawnArgs("it-child-a", "child-a first prompt", "inherit"))
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-spawn-a")
		part := hub.toolDone(t, mark, caller.ID, "session_spawn")
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("session_spawn = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		asks := hub.asks(mark, caller.ID)
		if len(asks) != 1 {
			t.Fatalf("asks = %d, want exactly 1", len(asks))
		}
		req := asks[0]
		if !strings.HasPrefix(req.ID, "gp_") || req.Tool != "session_spawn" || req.Metadata["galopin"] != true {
			t.Errorf("card = %+v", req)
		}
		if req.Metadata["title"] != "it-child-a" || req.Metadata["prompt"] != "child-a first prompt" || req.Metadata["workspaceId"] != ws1.ID {
			t.Errorf("card metadata = %+v", req.Metadata)
		}
		for _, env := range hub.since(mark) {
			if env.Event.Kind == backend.EventPermissionReplied && env.Event.By == "auto" {
				t.Errorf("a galopin approval was auto-replied: %+v", env.Event)
			}
		}
		kids := allTitled("it-child-a")
		if len(kids) != 1 {
			t.Fatalf("child sessions = %d, want 1", len(kids))
		}
		child := getSession(kids[0].ID)
		if child.SpawnedBy == nil || child.SpawnedBy.SessionID != caller.ID || child.SpawnedBy.Title != "it-caller-a" {
			t.Errorf("spawnedBy = %+v", child.SpawnedBy)
		}
		if child.ParentID != "" || child.RootID != child.ID {
			t.Errorf("spawned session must be its own root: parent=%q root=%q", child.ParentID, child.RootID)
		}
		if child.WorkspaceID != ws1.ID {
			t.Errorf("child workspace = %q, want the caller's %q", child.WorkspaceID, ws1.ID)
		}
		hub.waitIdle(t, mark, child.ID)
		if !strings.Contains(mockPrompts(), "child-a first prompt") {
			t.Errorf("the child's first prompt never reached the model")
		}
		found := false
		for _, r := range auditRows() {
			if r["tool"] == "session_spawn" && r["from"] == caller.ID && r["to"] == child.ID && r["decision"] == "done" {
				found = true
			}
		}
		if !found {
			t.Errorf("no audit row naming both sessions: %v", auditRows())
		}
		// The persisted marker survives the materializer's own re-reads.
		if got := oc.SpawnMarks()[child.ID]; got.SessionID != caller.ID {
			t.Errorf("SpawnMarks = %+v", oc.SpawnMarks())
		}
	})

	t.Run("spawn: allowed by the machine's rules goes through with no card; the child inherits the caller's allow", func(t *testing.T) {
		hub.setApprove(approveAll)
		setMachineRules(map[string]permrules.Action{"session_spawn": permrules.Allow})
		defer setMachineRules(nil)
		caller := newSession(ws1, "it-caller-auto", "")
		// The caller on Allow is the point: the spawned child inherits the
		// caller's word rather than starting on Ask.
		if err := oc.SetPermissionMode(ctx, ws1.Path, caller.ID, permrules.Allow); err != nil {
			t.Fatal(err)
		}
		route("trigger-spawn-auto", "session_spawn", spawnArgs("it-child-auto", "child-auto first prompt", "inherit"))
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-spawn-auto")
		part := hub.toolDone(t, mark, caller.ID, "session_spawn")
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("session_spawn = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		if asks := hub.asks(mark, caller.ID); len(asks) != 0 {
			t.Fatalf("a spawn the machine's rules allow raised a card: %+v", asks)
		}
		var out map[string]any
		if err := json.Unmarshal([]byte(part.Output), &out); err != nil || out["autoApproved"] != true {
			t.Errorf("result %q does not carry autoApproved: %v", part.Output, err)
		}
		if out["permissionMode"] != "allow" {
			t.Errorf("result %q does not carry the inherited permissionMode: %v", part.Output, err)
		}
		kids := allTitled("it-child-auto")
		if len(kids) != 1 {
			t.Fatalf("child sessions = %d, want 1", len(kids))
		}
		child := getSession(kids[0].ID)
		if child.PermissionMode != "allow" {
			t.Errorf("the child of an Allow-mode spawner is on %q, want allow", child.PermissionMode)
		}
		if child.SpawnedBy == nil || child.SpawnedBy.SessionID != caller.ID {
			t.Errorf("spawnedBy = %+v", child.SpawnedBy)
		}
		hub.waitIdle(t, mark, child.ID)
		found := false
		for _, r := range auditRows() {
			if r["tool"] == "session_spawn" && r["from"] == caller.ID && r["decision"] == "allow" && r["reason"] != nil {
				found = true
			}
		}
		if !found {
			t.Errorf("no decision:allow audit row: %v", auditRows())
		}
	})

	t.Run("spawn: the child inherits the caller's exceptions", func(t *testing.T) {
		hub.setApprove(approveAll)
		caller := newSession(ws1, "it-caller-exc", "")
		// The caller on Allow: the spawn itself needs no card, so the only
		// asks in this subtest are the child's own tool ones.
		if err := oc.SetPermissionMode(ctx, ws1.Path, caller.ID, permrules.Allow); err != nil {
			t.Fatal(err)
		}
		// The caller's own "always" for /tmp, recorded the way a card's
		// always does: an exception on the caller's root.
		if _, err := oc.AddException(ctx, ws1.Path, caller.ID, permrules.Exception{
			Permission: "external_directory",
			Patterns:   []string{"/tmp/*"},
		}); err != nil {
			t.Fatal(err)
		}
		secret := fmt.Sprintf("/tmp/galopin-it-exc-%d.txt", time.Now().UnixNano())
		if err := os.WriteFile(secret, []byte("outside-ok"), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(secret) })
		// Two routes: the caller spawns, the child then reads the file
		// outside its workspace — and /etc/hostname, which nothing allows,
		// as the control that the ask machinery fires at all. The control
		// route is registered FIRST: routes are prepended, and the exc turn
		// must match its own route before the older trigger still sitting
		// in the child's history matches the control one.
		route("trigger-child-ctl", "read", `{"path":"/etc/hostname"}`)
		route("trigger-child-exc", "read", fmt.Sprintf(`{"path":%q}`, secret))
		route("trigger-spawn-exc", "session_spawn", spawnArgs("it-child-exc", "child-exc first prompt", "inherit"))
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-spawn-exc")
		part := hub.toolDone(t, mark, caller.ID, "session_spawn")
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("session_spawn = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		if asks := hub.asks(mark, caller.ID); len(asks) != 0 {
			t.Fatalf("an allow spawn with an exception to inherit raised a card: %+v", asks)
		}
		kids := allTitled("it-child-exc")
		if len(kids) != 1 {
			t.Fatalf("child sessions = %d, want 1", len(kids))
		}
		child := getSession(kids[0].ID)
		hub.waitIdle(t, mark, child.ID)
		got := oc.Exceptions(child.ID)
		if len(got) != 1 || got[0].Permission != "external_directory" || len(got[0].Patterns) != 1 || got[0].Patterns[0] != "/tmp/*" {
			t.Fatalf("child exceptions = %+v, want the caller's external_directory /tmp/*", got)
		}
		auditFound := false
		for _, row := range auditRows() {
			if row["tool"] == "session_spawn" && row["from"] == caller.ID && row["to"] == child.ID && row["decision"] == "done" {
				if row["reason"] != "inherited 1 exception" {
					t.Errorf("spawn done row reason = %v, want the inherited count", row["reason"])
				}
				auditFound = true
			}
		}
		if !auditFound {
			t.Errorf("no done audit row naming the spawn: %v", auditRows())
		}
		// The control: something outside the workspace that nothing allows
		// still asks the child, so the empty card count above means the
		// exception, not a broken ask path.
		// The child (its own root, on Allow like its caller) goes back to Ask: on
		// Allow nothing outside would ask any more (ADR 0109).
		if err := oc.SetPermissionMode(ctx, ws1.Path, child.ID, permrules.Ask); err != nil {
			t.Fatal(err)
		}
		mark2 := hub.mark()
		prompt(child, ws1, "trigger-child-ctl")
		if ctl := hub.toolDone(t, mark2, child.ID, "read"); ctl.ToolStatus != backend.ToolCompleted {
			t.Fatalf("the control read did not complete: %+v", ctl)
		}
		ctlAsks := hub.asks(mark2, child.ID)
		if len(ctlAsks) == 0 || ctlAsks[0].Tool != "external_directory" {
			t.Errorf("the control read outside the workspace raised %+v, want an external_directory ask", ctlAsks)
		}
		// The exception is inherited (checked above); /tmp is a safe directory, so
		// the same read of /tmp asks no one even on Ask.
		mark3 := hub.mark()
		prompt(child, ws1, "trigger-child-exc")
		if p := hub.toolDone(t, mark3, child.ID, "read"); p.ToolStatus != backend.ToolCompleted {
			t.Fatalf("the /tmp read did not complete: %+v", p)
		}
		if asks := hub.asks(mark3, child.ID); len(asks) != 0 {
			t.Errorf("the child's /tmp read raised %+v, want none (a safe directory)", asks)
		}
	})

	t.Run("spawn: declined by the person creates nothing", func(t *testing.T) {
		hub.setApprove(rejectAll)
		caller := newSession(ws1, "it-caller-r", "")
		route("trigger-spawn-r", "session_spawn", spawnArgs("it-child-r", "never runs", "inherit"))
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-spawn-r")
		part := hub.toolDone(t, mark, caller.ID, "session_spawn")
		if part.ToolStatus != backend.ToolFailed || !strings.Contains(part.ToolError, "declined") {
			t.Fatalf("declined spawn = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		// The pinned refusal shape (PROTOCOL.md §6): exactly {"refused": "..."}.
		var shape map[string]string
		if err := json.Unmarshal([]byte(part.ToolError), &shape); err != nil || len(shape) != 1 || shape["refused"] == "" {
			t.Errorf("refusal error text = %q, want exactly {\"refused\": ...}", part.ToolError)
		}
		if n := len(allTitled("it-child-r")); n != 0 {
			t.Errorf("a declined spawn created %d sessions", n)
		}
	})

	t.Run("spawn: a plan-mode caller's escalation to build is a card naming both modes, even under an allow rule", func(t *testing.T) {
		hub.setApprove(rejectAll)
		setMachineRules(map[string]permrules.Action{"session_spawn": permrules.Allow})
		defer setMachineRules(nil)
		caller := newSession(ws1, "it-caller-plan", "plan")
		route("trigger-plan-up", "session_spawn", spawnArgs("it-child-up", "should be declined", "build"))
		route("trigger-plan-inherit", "session_spawn", spawnArgs("it-child-inh", "plan child prompt", "inherit"))
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-plan-up")
		part := hub.toolDone(t, mark, caller.ID, "session_spawn")
		if part.ToolStatus != backend.ToolFailed || !strings.Contains(part.ToolError, "declined") {
			t.Fatalf("declined escalation = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		asks := hub.asks(mark, caller.ID)
		if len(asks) != 1 || asks[0].Metadata["modeId"] != "build" || asks[0].Metadata["escalates"] != true || asks[0].Metadata["callerModeId"] != "plan" {
			t.Errorf("the escalation did not card with both modes named: %+v", asks)
		}
		if n := len(allTitled("it-child-up")); n != 0 {
			t.Errorf("a declined escalation created %d sessions", n)
		}
		hub.waitIdle(t, mark, caller.ID)
		mark = hub.mark()
		prompt(caller, ws1, "trigger-plan-inherit")
		part = hub.toolDone(t, mark, caller.ID, "session_spawn")
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("inheriting spawn = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		kids := allTitled("it-child-inh")
		if len(kids) != 1 {
			t.Fatalf("children = %d", len(kids))
		}
		if got := getSession(kids[0].ID).ModeID; got != "plan" {
			t.Errorf("a plan caller's child came out in mode %q, want plan", got)
		}
	})

	t.Run("spawn: no other workspace, ever", func(t *testing.T) {
		hub.setApprove(approveAll)
		caller := newSession(ws1, "it-caller-ws", "")
		route("trigger-ws-id", "session_spawn", mustJSON2(map[string]any{"title": "it-child-ws", "prompt": "elsewhere", "mode": "inherit", "workspaceId": ws2.ID}))
		route("trigger-ws-dir", "session_spawn", mustJSON2(map[string]any{"title": "it-child-ws2", "prompt": "elsewhere", "mode": "inherit", "directory": ws2.Path}))
		publish()
		for _, trig := range []string{"trigger-ws-id", "trigger-ws-dir"} {
			mark := hub.mark()
			prompt(caller, ws1, trig)
			part := hub.toolDone(t, mark, caller.ID, "session_spawn")
			if part.ToolStatus != backend.ToolFailed || !strings.Contains(part.ToolError, "unsupported argument") {
				t.Errorf("%s = %s / %q / %q", trig, part.ToolStatus, part.Output, part.ToolError)
			}
			hub.waitIdle(t, mark, caller.ID)
		}
		for _, title := range []string{"it-child-ws", "it-child-ws2"} {
			if n := len(allTitled(title)); n != 0 {
				t.Errorf("%s: %d sessions created despite the refusal", title, n)
			}
		}
		list, err := oc.ListSessions(ctx, ws2.Path)
		if err != nil {
			t.Fatal(err)
		}
		if len(list) != 0 {
			t.Errorf("the other workspace has %d sessions", len(list))
		}
	})

	t.Run("a forged caller is refused: a session id alone borrows nothing", func(t *testing.T) {
		victim := newSession(ws1, "it-victim", "build")
		start := time.Now()
		_, err := mc.agentTools.handle(ctx, backend.ToolCall{
			Tool: "session_spawn", SessionID: victim.ID, CallID: "call_forged",
			Args: []byte(spawnArgs("it-child-forged", "x", "inherit")),
		})
		if err == nil || !strings.Contains(err.Error(), "could not match") {
			t.Fatalf("forged call = %v", err)
		}
		if n := len(allTitled("it-child-forged")); n != 0 {
			t.Errorf("a forged call created %d sessions", n)
		}
		t.Logf("refused after %s", time.Since(start).Round(time.Millisecond))
	})

	t.Run("spawn limits: live sessions, rate, and chain depth", func(t *testing.T) {
		hub.setApprove(approveAll)
		caller := newSession(ws1, "it-caller-lim", "")
		slowRoute("slow-child")
		for i := 1; i <= 8; i++ {
			route(fmt.Sprintf("trigger-lim-%d", i), "session_spawn", spawnArgs(fmt.Sprintf("it-lim-%d", i), fmt.Sprintf("slow-child %d", i), "inherit"))
		}
		publish()
		spawn := func(i int) backend.Part {
			t.Helper()
			mark := hub.mark()
			prompt(caller, ws1, fmt.Sprintf("trigger-lim-%d", i))
			part := hub.toolDone(t, mark, caller.ID, "session_spawn")
			hub.waitIdle(t, mark, caller.ID)
			return part
		}
		settleTitles := func(ids ...int) {
			for _, i := range ids {
				for _, s := range allTitled(fmt.Sprintf("it-lim-%d", i)) {
					settle(t, s.ID)
				}
			}
		}
		for i := 1; i <= 3; i++ {
			if p := spawn(i); p.ToolStatus != backend.ToolCompleted {
				t.Fatalf("spawn %d = %s / %q", i, p.ToolStatus, p.ToolError)
			}
		}
		// Three spawned sessions are live: the fourth is refused.
		if p := spawn(4); p.ToolStatus != backend.ToolFailed || !strings.Contains(p.ToolError, "live spawn limit") {
			t.Fatalf("4th live spawn = %s / %q / %q", p.ToolStatus, p.Output, p.ToolError)
		}
		// They finish and pass the grace window: room again, until the rate
		// window (six attempts in ten minutes) closes.
		settleTitles(1, 2, 3)
		clock.advance(time.Minute)
		for _, i := range []int{5, 6, 7} {
			if p := spawn(i); p.ToolStatus != backend.ToolCompleted {
				t.Fatalf("spawn %d = %s / %q / %q", i, p.ToolStatus, p.Output, p.ToolError)
			}
		}
		settleTitles(5, 6, 7)
		clock.advance(time.Minute)
		if p := spawn(8); p.ToolStatus != backend.ToolFailed || !strings.Contains(p.ToolError, "rate limit") {
			t.Fatalf("7th spawn attempt in the window = %s / %q / %q", p.ToolStatus, p.Output, p.ToolError)
		}
		if n := len(allTitled("it-lim-8")); n != 0 {
			t.Errorf("the rate-limited spawn created %d sessions", n)
		}
		// The window is a window: ten minutes on, spawning is allowed again.
		clock.advance(11 * time.Minute)
		if p := spawn(8); p.ToolStatus != backend.ToolCompleted {
			t.Fatalf("spawn after the window = %s / %q / %q", p.ToolStatus, p.Output, p.ToolError)
		}

		// Chain depth: root -> c1 -> c2, and c2 may not spawn.
		root := newSession(ws1, "it-chain-root", "")
		route("trigger-chain-0", "session_spawn", spawnArgs("it-chain-1", "trigger-chain-1 go", "inherit"))
		route("trigger-chain-1", "session_spawn", spawnArgs("it-chain-2", "trigger-chain-2 go", "inherit"))
		route("trigger-chain-2", "session_spawn", spawnArgs("it-chain-3", "trigger-chain-3 go", "inherit"))
		publish()
		mark := hub.mark()
		prompt(root, ws1, "trigger-chain-0")
		hub.wait(t, mark, 120*time.Second, "the depth-2 spawn to be refused", func(e sessions.Envelope) bool {
			p := e.Event.Part
			return e.Event.Kind == backend.EventPart && p != nil && p.Tool == "session_spawn" && p.ToolStatus == backend.ToolFailed &&
				strings.Contains(p.ToolError, "spawn chain limit")
		})
		if n := len(allTitled("it-chain-3")); n != 0 {
			t.Errorf("a session at depth 2 spawned %d sessions", n)
		}
		if len(allTitled("it-chain-1")) != 1 || len(allTitled("it-chain-2")) != 1 {
			t.Errorf("the chain root->1->2 was not built")
		}
	})

	t.Run("session_list: top-level sessions of the machine, own tree marked", func(t *testing.T) {
		hub.setApprove(approveAll)
		caller := newSession(ws1, "it-caller-list", "")
		route("trigger-list", "session_list", `{"note":"x"}`)
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-list")
		part := hub.toolDone(t, mark, caller.ID, "session_list")
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("session_list = %s / %q", part.ToolStatus, part.ToolError)
		}
		var rows []map[string]any
		if err := json.Unmarshal([]byte(part.Output), &rows); err != nil {
			t.Fatalf("output %q: %v", part.Output, err)
		}
		saw := map[string]map[string]any{}
		for _, r := range rows {
			saw[r["title"].(string)] = r
		}
		for _, want := range []string{"it-caller-a", "it-child-a", "it-caller-list"} {
			if saw[want] == nil {
				t.Errorf("%s is not listed: %s", want, part.Output)
			}
		}
		if r := saw["it-child-a"]; r != nil {
			if sb, _ := r["spawnedBy"].(map[string]any); sb == nil || sb["title"] != "it-caller-a" {
				t.Errorf("spawned row = %+v", r)
			}
		}
		if r := saw["it-caller-list"]; r != nil && r["note"] == nil {
			t.Errorf("the caller's own row is not marked: %+v", r)
		}
		if a := hub.asks(mark, caller.ID); len(a) != 0 {
			t.Errorf("a read-only list raised an ask: %+v", a)
		}
	})

	t.Run("deleting the spawner leaves the spawned session, and its spawnedBy marker survives", func(t *testing.T) {
		spawners := allTitled("it-caller-a")
		kids := allTitled("it-child-a")
		if len(spawners) != 1 || len(kids) != 1 {
			t.Fatalf("spawner/child sessions = %d/%d, want 1/1", len(spawners), len(kids))
		}
		spawnerID, childID := spawners[0].ID, kids[0].ID
		if _, operr := mc.Handle(ctx, "session.delete", mustJSONArgs(t, map[string]any{"sessionId": spawnerID})); operr != nil {
			t.Fatalf("session.delete spawner: %+v", operr)
		}
		if got := allTitled("it-caller-a"); len(got) != 0 {
			t.Fatalf("the spawner is still listed after delete: %+v", got)
		}
		// A spawned session is a peer: no parent edge, so nothing cascades.
		left := allTitled("it-child-a")
		if len(left) != 1 || left[0].ID != childID {
			t.Fatalf("the spawned session did not survive its spawner: %+v", left)
		}
		child := getSession(childID)
		if child.ParentID != "" || child.RootID != child.ID {
			t.Errorf("spawned session must stay its own root: parent=%q root=%q", child.ParentID, child.RootID)
		}
		if child.SpawnedBy == nil || child.SpawnedBy.SessionID != spawnerID || child.SpawnedBy.Title != "it-caller-a" {
			t.Errorf("spawnedBy after the spawner's delete = %+v", child.SpawnedBy)
		}
	})

	t.Run("send: approved, delivered as an agent message; refusals; hop and pair limits", func(t *testing.T) {
		hub.setApprove(approveAll)
		a := newSession(ws1, "it-send-a", "")
		b := newSession(ws2, "it-send-b", "")
		route("trigger-send-self", "session_send", mustJSON2(map[string]any{"target": a.ID, "text": "to myself"}))
		route("trigger-send-nope", "session_send", mustJSON2(map[string]any{"target": "ses_doesnotexist", "text": "x"}))
		route("trigger-send-1", "session_send", mustJSON2(map[string]any{"target": b.ID, "text": "hello from a"}))
		publish()

		// Refusals raise no ask.
		for _, tc := range []struct{ trig, want string }{
			{"trigger-send-self", "yourself"},
			{"trigger-send-nope", "no such session"},
		} {
			mark := hub.mark()
			prompt(a, ws1, tc.trig)
			part := hub.toolDone(t, mark, a.ID, "session_send")
			if part.ToolStatus != backend.ToolFailed || !strings.Contains(part.ToolError, tc.want) {
				t.Errorf("%s = %s / %q / %q", tc.trig, part.ToolStatus, part.Output, part.ToolError)
			}
			if asks := hub.asks(mark, a.ID); len(asks) != 0 {
				t.Errorf("%s raised an ask", tc.trig)
			}
			hub.waitIdle(t, mark, a.ID)
		}

		mark := hub.mark()
		prompt(a, ws1, "trigger-send-1")
		part := hub.toolDone(t, mark, a.ID, "session_send")
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("send = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		asks := hub.asks(mark, a.ID)
		if len(asks) != 1 || asks[0].Tool != "session_send" || asks[0].Metadata["galopin"] != true || asks[0].Metadata["text"] != "hello from a" {
			t.Fatalf("send card = %+v", asks)
		}
		if hop, _ := asks[0].Metadata["hop"].(int); hop != 1 {
			t.Errorf("card hop = %v", asks[0].Metadata["hop"])
		}
		hub.wait(t, mark, 60*time.Second, "b's user message marked sentBy", func(e sessions.Envelope) bool {
			m := e.Event.Message
			return e.SessionID == b.ID && e.Event.Kind == backend.EventMessage && m != nil && m.Role == "user" && m.SentBy != nil &&
				m.SentBy.SessionID == a.ID && m.SentBy.Title == "it-send-a" && m.SentBy.Hop == 1
		})
		hub.waitIdle(t, mark, b.ID)
		if !strings.Contains(mockPrompts(), "hello from a") || !strings.Contains(mockPrompts(), "not by your person") {
			t.Errorf("the target's model did not get the message and the sender preface")
		}
		// The preface is a synthetic part: the transcript never shows it as the person's text.
		res, operr := mc.Handle(ctx, "session.sync", mustJSONArgs(t, map[string]any{"sessionId": b.ID}))
		if operr != nil {
			t.Fatal(operr)
		}
		snap := res.(map[string]any)["snapshot"].(*backend.Transcript)
		sawSynthetic, sawText := false, false
		for _, e := range snap.Messages {
			if e.Message.Role != "user" || e.Message.SentBy == nil {
				continue
			}
			if e.Message.SentBy.Hop != 1 {
				t.Errorf("snapshot sentBy = %+v", e.Message.SentBy)
			}
			for _, p := range e.Parts {
				if p.Type == backend.PartText && p.Synthetic && strings.Contains(p.Text, "not by your person") {
					sawSynthetic = true
				}
				if p.Type == backend.PartText && !p.Synthetic && p.Text == "hello from a" {
					sawText = true
				}
			}
		}
		if !sawSynthetic || !sawText {
			t.Errorf("snapshot parts: synthetic preface=%v, plain text=%v", sawSynthetic, sawText)
		}

		// A declined send delivers nothing.
		hub.setApprove(rejectAll)
		route("trigger-send-rej", "session_send", mustJSON2(map[string]any{"target": b.ID, "text": "never delivered"}))
		publish()
		mark = hub.mark()
		prompt(a, ws1, "trigger-send-rej")
		part = hub.toolDone(t, mark, a.ID, "session_send")
		if part.ToolStatus != backend.ToolFailed || !strings.Contains(part.ToolError, "declined") {
			t.Errorf("declined send = %s / %q", part.ToolStatus, part.ToolError)
		}
		if strings.Contains(mockPrompts(), "never delivered") {
			t.Errorf("a declined send reached the target")
		}
		hub.setApprove(approveAll)
	})

	t.Run("send: hop 4 falls back to a card instead of refusing; hop 1-3 under an allow rule need none", func(t *testing.T) {
		hub.setApprove(approveAll)
		setMachineRules(map[string]permrules.Action{"session_send": permrules.Allow})
		defer setMachineRules(nil)
		s := make([]backend.Session, 5)
		for i := range s {
			s[i] = newSession(ws1, fmt.Sprintf("it-hop-%d", i), "build")
		}
		// s0 (a person's prompt, hop 0) -> s1 (hop 1) -> s2 (2) -> s3 (3) -> s4 (hop 4: a card).
		route("trigger-hop-0", "session_send", mustJSON2(map[string]any{"target": s[1].ID, "text": "trigger-hop-1 relay"}))
		route("trigger-hop-1", "session_send", mustJSON2(map[string]any{"target": s[2].ID, "text": "trigger-hop-2 relay"}))
		route("trigger-hop-2", "session_send", mustJSON2(map[string]any{"target": s[3].ID, "text": "trigger-hop-3 relay"}))
		route("trigger-hop-3", "session_send", mustJSON2(map[string]any{"target": s[4].ID, "text": "trigger-hop-4 relay"}))
		publish()
		mark := hub.mark()
		prompt(s[0], ws1, "trigger-hop-0")
		hub.wait(t, mark, 120*time.Second, "the 4th hop to reach s4", func(e sessions.Envelope) bool {
			m := e.Event.Message
			return e.SessionID == s[4].ID && e.Event.Kind == backend.EventMessage && m != nil && m.Role == "user" && m.SentBy != nil && m.SentBy.Hop == 4
		})
		hub.waitIdle(t, mark, s[3].ID)
		for i := 0; i < 4; i++ {
			asks := hub.asks(mark, s[i].ID)
			switch {
			case i < 3 && len(asks) != 0:
				t.Errorf("hop %d under an allow rule raised a card: %+v", i+1, asks)
			case i == 3 && (len(asks) != 1 || asks[0].Tool != "session_send" || asks[0].Metadata["hop"] != 4):
				t.Errorf("hop 4 did not fall back to exactly one card: %+v", asks)
			}
		}
	})

	t.Run("send: an allow rule skips the card whatever the modes; without one an Ask session's every send asks", func(t *testing.T) {
		hub.setApprove(approveAll)
		setMachineRules(map[string]permrules.Action{"session_send": permrules.Allow})
		defer setMachineRules(nil)
		a := newSession(ws1, "it-auto-a", "build")
		b := newSession(ws1, "it-auto-b", "build")
		p := newSession(ws1, "it-auto-plan", "plan")
		q := newSession(ws1, "it-auto-plan-q", "plan")
		// The mock matches a trigger anywhere in a session's history, so a
		// session that has received a message must not be used as a sender
		// again or it would replay its first trigger: each reply goes to a
		// fresh session.
		a2 := newSession(ws1, "it-auto-a2", "build")
		b3 := newSession(ws1, "it-auto-b3", "build")
		send := func(tag string, target backend.Session, text string) string {
			route(tag, "session_send", mustJSON2(map[string]any{"target": target.ID, "text": text}))
			return tag
		}
		aToB := send("trigger-auto-ab", b, "auto hello b")
		bToA := send("trigger-auto-ba", a2, "auto hello a2")
		aToPlan := send("trigger-auto-aq", q, "auto hello plan")
		pToB := send("trigger-auto-pb", b3, "plan asks build")
		publish()

		run := func(from backend.Session, ws workspaces.Workspace, trig string) (backend.Part, []backend.PermissionRequest) {
			mark := hub.mark()
			prompt(from, ws, trig)
			part := hub.toolDone(t, mark, from.ID, "session_send")
			hub.waitIdle(t, mark, from.ID)
			return part, hub.asks(mark, from.ID)
		}
		for _, c := range []struct {
			name     string
			from     backend.Session
			ws       workspaces.Workspace
			trig     string
			wantCard bool
		}{
			{"build->build", a, ws1, aToB, false},
			{"build->build back", b, ws1, bToA, false},
			{"build->plan", a, ws1, aToPlan, false},
			// There is no mode comparison any more: the machine's rule is the
			// whole answer, so a plan session's send to build is allowed too.
			{"plan->build", p, ws1, pToB, false},
		} {
			part, asks := run(c.from, c.ws, c.trig)
			if part.ToolStatus != backend.ToolCompleted {
				t.Fatalf("%s = %s / %q / %q", c.name, part.ToolStatus, part.Output, part.ToolError)
			}
			if c.wantCard && (len(asks) != 1 || asks[0].Tool != "session_send") {
				t.Errorf("%s: want exactly one card, got %+v", c.name, asks)
			}
			if !c.wantCard {
				if len(asks) != 0 {
					t.Errorf("%s: an auto-approved send raised a card: %+v", c.name, asks)
				}
				if part.Output != `{"autoApproved":true}` {
					t.Errorf("%s: result = %q, want the autoApproved marker", c.name, part.Output)
				}
			} else if part.Output != "{}" {
				t.Errorf("%s: a carded send's result = %q, want {}", c.name, part.Output)
			}
		}
		autos := 0
		for _, r := range auditRows() {
			if r["tool"] == "session_send" && r["decision"] == "allow" && (r["from"] == a.ID || r["from"] == b.ID || r["from"] == p.ID) && r["reason"] != nil {
				autos++
			}
		}
		if autos != 4 {
			t.Errorf("decision:allow audit rows = %d, want 4: %v", autos, auditRows())
		}
	})

	t.Run("send: an Allow-word session sends with no card and no rule", func(t *testing.T) {
		hub.setApprove(approveAll)
		setMachineRules(nil)
		defer setMachineRules(nil)
		a := newSession(ws1, "it-word-a", "build")
		b := newSession(ws1, "it-word-b", "build")
		if err := oc.SetPermissionMode(ctx, ws1.Path, a.ID, permrules.Allow); err != nil {
			t.Fatal(err)
		}
		route("trigger-word-ab", "session_send", mustJSON2(map[string]any{"target": b.ID, "text": "blanket hello"}))
		publish()
		mark := hub.mark()
		prompt(a, ws1, "trigger-word-ab")
		part := hub.toolDone(t, mark, a.ID, "session_send")
		hub.waitIdle(t, mark, a.ID)
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("send = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		if asks := hub.asks(mark, a.ID); len(asks) != 0 {
			t.Errorf("an Allow-word send with no rule raised a card: %+v", asks)
		}
		if part.Output != `{"autoApproved":true}` {
			t.Errorf("result = %q, want the autoApproved marker", part.Output)
		}
		// The same send from an Ask-word session still asks.
		if err := oc.SetPermissionMode(ctx, ws1.Path, b.ID, permrules.Ask); err != nil {
			t.Fatal(err)
		}
		route("trigger-word-ba", "session_send", mustJSON2(map[string]any{"target": a.ID, "text": "blanket no"}))
		// Without this, a's turn on the message would match trigger-word-ab
		// again and send to b, whose turn would then raise a second card.
		textRoute("blanket no")
		publish()
		mark = hub.mark()
		prompt(b, ws1, "trigger-word-ba")
		part = hub.toolDone(t, mark, b.ID, "session_send")
		hub.waitIdle(t, mark, b.ID)
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("send = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		if asks := hub.asks(mark, b.ID); len(asks) != 1 || asks[0].Tool != "session_send" {
			t.Errorf("an Ask-word send with no rule must raise exactly one card, got %+v", asks)
		}
	})

	t.Run("send: a cross-workspace send under an allow rule shows a card", func(t *testing.T) {
		hub.setApprove(approveAll)
		setMachineRules(map[string]permrules.Action{"session_send": permrules.Allow})
		defer setMachineRules(nil)
		// The rule allows sends, but the target is in another workspace: the
		// unattended reach of a send is its own workspace only.
		a := newSession(ws1, "it-xws-a", "build")
		b := newSession(ws2, "it-xws-b", "build")
		route("trigger-xws-ab", "session_send", mustJSON2(map[string]any{"target": b.ID, "text": "across workspaces"}))
		publish()
		mark := hub.mark()
		prompt(a, ws1, "trigger-xws-ab")
		part := hub.toolDone(t, mark, a.ID, "session_send")
		if part.ToolStatus != backend.ToolCompleted || part.Output != "{}" {
			t.Errorf("cross-workspace send = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		if asks := hub.asks(mark, a.ID); len(asks) != 1 || asks[0].Tool != "session_send" {
			t.Errorf("want exactly one card, got %+v", asks)
		}
		hub.waitIdle(t, mark, a.ID)
	})

	t.Run("send: per-pair rate limit refuses the 6th message in a minute", func(t *testing.T) {
		hub.setApprove(approveAll)
		a := newSession(ws1, "it-rate-a", "build")
		b := newSession(ws2, "it-rate-b", "build")
		for i := 1; i <= 6; i++ {
			route(fmt.Sprintf("trigger-rate-%d", i), "session_send", mustJSON2(map[string]any{"target": b.ID, "text": fmt.Sprintf("rate message %d", i)}))
		}
		publish()
		for i := 1; i <= 6; i++ {
			mark := hub.mark()
			prompt(a, ws1, fmt.Sprintf("trigger-rate-%d", i))
			part := hub.toolDone(t, mark, a.ID, "session_send")
			switch {
			case i <= 5 && part.ToolStatus != backend.ToolCompleted:
				t.Fatalf("send %d = %s / %q", i, part.ToolStatus, part.ToolError)
			case i == 6 && (part.ToolStatus != backend.ToolFailed || !strings.Contains(part.ToolError, "rate limit")):
				t.Fatalf("6th send = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
			}
			hub.waitIdle(t, mark, a.ID)
			if i <= 5 {
				hub.waitIdle(t, mark, b.ID)
			}
		}
	})

	t.Run("send: a busy target folds the message into its running turn (steer)", func(t *testing.T) {
		hub.setApprove(approveAll)
		a := newSession(ws1, "it-fold-a", "")
		b := newSession(ws2, "it-fold-b", "")
		slowRoute("slow-target")
		route("trigger-fold", "session_send", mustJSON2(map[string]any{"target": b.ID, "text": "folded message"}))
		publish()
		mark := hub.mark()
		prompt(b, ws2, "slow-target work")
		hub.wait(t, mark, 30*time.Second, "b to be busy", func(e sessions.Envelope) bool {
			return e.SessionID == b.ID && e.Event.Kind == backend.EventStatus && e.Event.Status == backend.StatusBusy
		})
		prompt(a, ws1, "trigger-fold")
		part := hub.toolDone(t, mark, a.ID, "session_send")
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("send to a busy target = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		hub.waitIdle(t, mark, b.ID)
		// One continuous turn: the message reached the model, and b had no
		// idle between its first busy and the end that came after the fold.
		if !strings.Contains(mockPrompts(), "folded message") {
			t.Fatalf("the folded message never reached the model")
		}
		// opencode announces one idle twice (session.status and session.idle):
		// count transitions, not events.
		idles, folded, prevIdle := 0, false, false
		for _, e := range hub.since(mark) {
			if e.SessionID != b.ID {
				continue
			}
			if e.Event.Kind == backend.EventStatus {
				nowIdle := e.Event.Status == backend.StatusIdle
				if nowIdle && prevIdle {
					continue
				}
				prevIdle = nowIdle
			}
			if e.Event.Kind == backend.EventMessage && e.Event.Message != nil && e.Event.Message.SentBy != nil {
				folded = true
			}
			if e.Event.Kind == backend.EventStatus && e.Event.Status == backend.StatusIdle {
				idles++
				if !folded {
					t.Errorf("b went idle before the sent message arrived: the turn was not steered")
				}
			}
		}
		if !folded {
			t.Errorf("b's transcript never got the sentBy message")
		}
		if idles != 1 {
			t.Errorf("b went idle %d times; a folded message is one continuous turn (want 1)", idles)
		}
	})

	t.Run("spawn and send follow the machine's rule for the tool: absent and ask card, allow does not, deny refuses", func(t *testing.T) {
		type rules = map[string]permrules.Action
		for i, c := range []struct {
			name     string
			rules    rules
			wantCard bool
			refused  bool
		}{
			// opencode's own default is "*": allow. It says nothing about these
			// two tools: reading it as consent would enable session traffic on
			// every machine that never wrote a rule.
			{"absent, under opencode's default * allow", nil, true, false},
			{"explicit allow", rules{"session_spawn": permrules.Allow, "session_send": permrules.Allow}, false, false},
			{"explicit deny", rules{"session_spawn": permrules.Deny, "session_send": permrules.Deny}, false, true},
		} {
			hub.setApprove(approveAll)
			setMachineRules(c.rules)
			caller := newSession(ws1, fmt.Sprintf("it-rule-caller-%d", i), "build")
			target := newSession(ws1, fmt.Sprintf("it-rule-target-%d", i), "build")
			spawnTag, sendTag := fmt.Sprintf("trigger-rule-spawn-%d", i), fmt.Sprintf("trigger-rule-send-%d", i)
			childTitle := fmt.Sprintf("it-rule-child-%d", i)
			route(spawnTag, "session_spawn", spawnArgs(childTitle, "rule child prompt", "inherit"))
			route(sendTag, "session_send", mustJSON2(map[string]any{"target": target.ID, "text": "rule hello"}))
			publish()

			for _, tool := range []string{"session_spawn", "session_send"} {
				tag := spawnTag
				if tool == "session_send" {
					tag = sendTag
				}
				mark := hub.mark()
				prompt(caller, ws1, tag)
				env := hub.wait(t, mark, 90*time.Second, tool+" to finish", func(e sessions.Envelope) bool {
					p := e.Event.Part
					return e.SessionID == caller.ID && e.Event.Kind == backend.EventPart && p != nil &&
						(p.Tool == tool || p.Tool == "invalid") && (p.ToolStatus == backend.ToolCompleted || p.ToolStatus == backend.ToolFailed)
				})
				part := *env.Event.Part
				hub.waitIdle(t, mark, caller.ID)
				asks := hub.asks(mark, caller.ID)
				switch {
				case c.refused:
					// Either galopin refused it (the rule's text) or opencode
					// withdrew the tool for a denied key before galopin was
					// reached; both are a refusal with no card.
					galopinRefused := part.ToolStatus == backend.ToolFailed && strings.Contains(part.ToolError, "refused")
					if !(galopinRefused || part.Tool == "invalid") || len(asks) != 0 {
						t.Errorf("%s / %s: want a refusal and no card, got tool=%s status=%s err=%q asks=%+v", c.name, tool, part.Tool, part.ToolStatus, part.ToolError, asks)
					}
				case c.wantCard:
					if part.ToolStatus != backend.ToolCompleted || len(asks) != 1 || !strings.HasPrefix(asks[0].ID, "gp_") || asks[0].Tool != tool {
						t.Errorf("%s / %s: want exactly one gp_ card and a completed call, got %s %q asks=%+v", c.name, tool, part.ToolStatus, part.ToolError, asks)
					}
				default:
					if part.ToolStatus != backend.ToolCompleted || len(asks) != 0 {
						t.Errorf("%s / %s: want no card and a completed call, got %s %q asks=%+v", c.name, tool, part.ToolStatus, part.ToolError, asks)
					}
				}
			}
			spawned := len(allTitled(childTitle))
			if want := map[bool]int{true: 0, false: 1}[c.refused]; spawned != want {
				t.Errorf("%s: spawned sessions = %d, want %d", c.name, spawned, want)
			}
		}
		setMachineRules(nil)
	})

	t.Run("a refused spawn spends none of the rate budget", func(t *testing.T) {
		hub.setApprove(approveAll)
		setMachineRules(map[string]permrules.Action{"session_spawn": permrules.Deny})
		caller := newSession(ws1, "it-deny-budget", "build")
		for i := 0; i < 8; i++ {
			tag := fmt.Sprintf("trigger-deny-budget-%d", i)
			route(tag, "session_spawn", spawnArgs(fmt.Sprintf("it-deny-budget-child-%d", i), "never", "inherit"))
		}
		publish()
		for i := 0; i < 8; i++ {
			mark := hub.mark()
			prompt(caller, ws1, fmt.Sprintf("trigger-deny-budget-%d", i))
			hub.wait(t, mark, 60*time.Second, "the refused spawn", func(e sessions.Envelope) bool {
				p := e.Event.Part
				return e.SessionID == caller.ID && e.Event.Kind == backend.EventPart && p != nil && (p.Tool == "session_spawn" || p.Tool == "invalid") &&
					(p.ToolStatus == backend.ToolCompleted || p.ToolStatus == backend.ToolFailed)
			})
			hub.waitIdle(t, mark, caller.ID)
		}
		// Eight refusals would have exceeded the spawn rate limit (six per
		// ten minutes) had they counted; an allow right after still works.
		setMachineRules(map[string]permrules.Action{"session_spawn": permrules.Allow})
		route("trigger-after-deny", "session_spawn", spawnArgs("it-after-deny-child", "after", "inherit"))
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-after-deny")
		part := hub.toolDone(t, mark, caller.ID, "session_spawn")
		if part.ToolStatus != backend.ToolCompleted {
			t.Errorf("a spawn after eight refusals = %s / %q: the refusals spent the rate budget", part.ToolStatus, part.ToolError)
		}
		hub.waitIdle(t, mark, caller.ID)
		setMachineRules(nil)
	})

	// grantCoordination gives a session an explicit allow for the tools (a
	// blanket exception per key); an empty list removes them. session.grantCoordination
	// itself is a deprecated no-op.
	grantCoordination := func(t *testing.T, sessionID string, keys []string) {
		t.Helper()
		dir, _, operr := mc.resolveSession(sessionID)
		if operr != nil {
			t.Fatalf("resolveSession: %+v", operr)
		}
		if err := allowTools(dir, sessionID, keys); err != nil {
			t.Fatal(err)
		}
	}
	runTool := func(t *testing.T, from backend.Session, ws workspaces.Workspace, trigger, tool string) (backend.Part, []backend.PermissionRequest) {
		t.Helper()
		mark := hub.mark()
		prompt(from, ws, trigger)
		part := hub.toolDone(t, mark, from.ID, tool)
		hub.waitIdle(t, mark, from.ID)
		return part, hub.asks(mark, from.ID)
	}

	t.Run("grant: a granted session reads another session's text and messages it with no card", func(t *testing.T) {
		// Nobody is there to answer: a card would leave the call pending and the
		// subtest would time out instead of passing.
		hub.setApprove(func(*backend.PermissionRequest) string { return "" })
		a := newSession(ws1, "it-grant-a", "build")
		b := newSession(ws1, "it-grant-b", "build")
		prompt(b, ws1, "it-grant-b-seed: the staging deploy is blocked on the migration")
		settle(t, b.ID)

		grantCoordination(t, a.ID, []string{"session_list", "session_read", "session_send"})
		route("trigger-grant-read", "session_read", mustJSON2(map[string]any{"target": b.ID, "last": 10}))
		route("trigger-grant-send", "session_send", mustJSON2(map[string]any{"target": b.ID, "text": "it-grant-message: please retry the migration"}))
		publish()

		part, asks := runTool(t, a, ws1, "trigger-grant-read", "session_read")
		if part.ToolStatus != backend.ToolCompleted {
			t.Fatalf("session_read = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		for _, want := range []string{"[user · ", "it-grant-b-seed: the staging deploy is blocked", "[assistant · "} {
			if !strings.Contains(part.Output, want) {
				t.Errorf("read output lacks %q:\n%s", want, part.Output)
			}
		}
		if len(asks) != 0 {
			t.Errorf("a granted read raised a card: %+v", asks)
		}

		part, asks = runTool(t, a, ws1, "trigger-grant-send", "session_send")
		if part.ToolStatus != backend.ToolCompleted || part.Output != `{"autoApproved":true}` {
			t.Fatalf("session_send = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		if len(asks) != 0 {
			t.Errorf("a granted send raised a card: %+v", asks)
		}
		hub.waitIdle(t, 0, b.ID)
		if !strings.Contains(mockPrompts(), "it-grant-message: please retry the migration") {
			t.Error("the message never reached b's model")
		}
		reads, sends := 0, 0
		for _, r := range auditRows() {
			if r["from"] == a.ID && r["decision"] == "allow" && r["reason"] == "rule" {
				switch r["tool"] {
				case "session_read":
					reads++
				case "session_send":
					sends++
				}
			}
		}
		if reads != 1 || sends != 1 {
			t.Errorf("audit allow rows: reads=%d sends=%d, want 1 and 1: %v", reads, sends, auditRows())
		}
		raw, _ := os.ReadFile(filepath.Join(dirs["state"], "audit.log"))
		if strings.Contains(string(raw), "the staging deploy is blocked") {
			t.Error("what a read returned reached the audit log")
		}

		// The same read without a grant asks.
		c := newSession(ws1, "it-grant-c", "build")
		route("trigger-grant-ungranted", "session_read", mustJSON2(map[string]any{"target": b.ID, "last": 5}))
		publish()
		mark := hub.mark()
		prompt(c, ws1, "trigger-grant-ungranted")
		hub.wait(t, mark, 60*time.Second, "an ungranted session's read card", func(e sessions.Envelope) bool {
			return e.SessionID == c.ID && e.Event.Kind == backend.EventPermissionAsked && e.Event.Request != nil && e.Event.Request.Tool == "session_read"
		})
		hub.setApprove(rejectAll)
		for _, env := range hub.since(mark) {
			if env.SessionID == c.ID && env.Event.Kind == backend.EventPermissionAsked && env.Event.Request != nil {
				raw, _ := json.Marshal(map[string]any{"sessionId": c.ID, "requestId": env.Event.Request.ID, "decision": "reject"})
				_, _ = mc.Handle(ctx, "permission.reply", raw)
			}
		}
		hub.waitIdle(t, mark, c.ID)

		// Clearing the grant puts a's calls back behind a card.
		grantCoordination(t, a.ID, []string{})
		hub.setApprove(func(*backend.PermissionRequest) string { return "" })
		route("trigger-grant-cleared", "session_read", mustJSON2(map[string]any{"target": b.ID, "last": 3}))
		publish()
		mark = hub.mark()
		prompt(a, ws1, "trigger-grant-cleared")
		card := hub.wait(t, mark, 60*time.Second, "a card once the grant is cleared", func(e sessions.Envelope) bool {
			return e.SessionID == a.ID && e.Event.Kind == backend.EventPermissionAsked && e.Event.Request != nil && e.Event.Request.Tool == "session_read"
		})
		raw, _ = json.Marshal(map[string]any{"sessionId": a.ID, "requestId": card.Event.Request.ID, "decision": "reject"})
		_, _ = mc.Handle(ctx, "permission.reply", raw)
		hub.waitIdle(t, mark, a.ID)
	})

	t.Run("grant: another workspace still asks, and a local deny refuses", func(t *testing.T) {
		hub.setApprove(approveAll)
		defer setMachineCeiling(nil)
		a := newSession(ws1, "it-ceil-a", "build")
		b := newSession(ws1, "it-ceil-b", "build")
		x := newSession(ws2, "it-ceil-x", "build")
		grantCoordination(t, a.ID, []string{"session_read", "session_send"})
		route("trigger-ceil-xread", "session_read", mustJSON2(map[string]any{"target": x.ID}))
		publish()

		// A grant covers sessions of the same workspace only: another one asks.
		part, asks := runTool(t, a, ws1, "trigger-ceil-xread", "session_read")
		if part.ToolStatus != backend.ToolCompleted || len(asks) != 1 || asks[0].Tool != "session_read" {
			t.Errorf("a cross-workspace read = %s / %q, asks %+v, want one card", part.ToolStatus, part.ToolError, asks)
		}

		// A local deny of the agents class leaves nothing to grant: the call is
		// refused, never run and never carded.
		setMachineCeiling(map[string]permrules.Action{"session_read": permrules.Deny})
		route("trigger-ceil-deny", "session_read", mustJSON2(map[string]any{"target": b.ID}))
		publish()
		mark := hub.mark()
		prompt(a, ws1, "trigger-ceil-deny")
		hub.waitIdle(t, mark, a.ID)
		for _, env := range hub.since(mark) {
			if env.SessionID != a.ID {
				continue
			}
			if p := env.Event.Part; p != nil && p.Tool == "session_read" && p.ToolStatus == backend.ToolCompleted {
				t.Errorf("a read ran under a ceiling of deny: %q", p.Output)
			}
			if env.Event.Kind == backend.EventPermissionAsked {
				t.Errorf("a ceiling of deny raised a card: %+v", env.Event.Request)
			}
		}
	})

	t.Run("report-back: a delegate's final message reaches its spawner with no polling, no card; report:false stays silent", func(t *testing.T) {
		hub.setApprove(approveAll)
		caller := newSession(ws1, "it-caller-r", "")
		route("trigger-spawn-r", "session_spawn", mustJSON2(map[string]any{"title": "it-child-r", "prompt": "child-r first prompt", "mode": "inherit"}))
		// The turn that answers the report must not repeat the spawn.
		routes = append([]map[string]any{{"contains": "Report from it-child-r", "scenario": map[string]any{
			"content": []string{"noted"}, "chunkDelayMs": 5, "finishReason": "stop"}}}, routes...)
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-spawn-r")
		hub.toolDone(t, mark, caller.ID, "session_spawn")
		kids := allTitled("it-child-r")
		if len(kids) != 1 {
			t.Fatalf("child sessions = %d, want 1", len(kids))
		}
		deadline := time.Now().Add(90 * time.Second)
		want := "Report from it-child-r (session " + kids[0].ID + ")"
		for !strings.Contains(mockPrompts(), want) {
			if time.Now().After(deadline) {
				t.Fatalf("the spawner never received the report; the model saw:\n%s", mockPrompts())
			}
			time.Sleep(200 * time.Millisecond)
		}
		// The report is not a hop, a read or a send: the only card was the spawn's.
		for _, a := range hub.asks(mark, caller.ID) {
			if a.Tool != "session_spawn" {
				t.Errorf("the report raised a card: %+v", a)
			}
		}
		for _, r := range auditRows() {
			if r["from"] == caller.ID && (r["tool"] == "session_read" || r["tool"] == "session_send") {
				t.Errorf("the spawner polled instead of waiting: %v", r)
			}
		}

		// report:false: the child runs, nothing comes back.
		route("trigger-spawn-q", "session_spawn", mustJSON2(map[string]any{"title": "it-child-q", "prompt": "child-q first prompt", "mode": "inherit", "report": false}))
		publish()
		caller2 := newSession(ws1, "it-caller-q", "")
		mark = hub.mark()
		prompt(caller2, ws1, "trigger-spawn-q")
		hub.toolDone(t, mark, caller2.ID, "session_spawn")
		kids = allTitled("it-child-q")
		if len(kids) != 1 {
			t.Fatalf("child sessions = %d, want 1", len(kids))
		}
		settle(t, kids[0].ID)
		hub.waitIdle(t, mark, caller2.ID) // a report would have started its turn before this idle
		if strings.Contains(mockPrompts(), "Report from it-child-q") {
			t.Errorf("report:false still reported")
		}
	})

	t.Run("cleanup: a busy delegate is stopped and deleted with no card; a stranger and a machine deny are refused", func(t *testing.T) {
		hub.setApprove(approveAll)
		caller := newSession(ws1, "it-caller-cl", "")
		stranger := newSession(ws1, "it-stranger-cl", "")
		// The delegate's first turn is slow, so it is still running when the
		// cleanup arrives.
		slowRoute("child-cl first prompt")
		route("trigger-spawn-cl", "session_spawn", spawnArgs("it-child-cl", "child-cl first prompt", "inherit"))
		route("trigger-clean-stranger", "session_cleanup", mustJSON2(map[string]any{"target": stranger.ID}))
		publish()
		mark := hub.mark()
		prompt(caller, ws1, "trigger-spawn-cl")
		hub.toolDone(t, mark, caller.ID, "session_spawn")
		hub.waitIdle(t, mark, caller.ID)
		kids := allTitled("it-child-cl")
		if len(kids) != 1 {
			t.Fatalf("child sessions = %d, want 1", len(kids))
		}
		kidID := kids[0].ID

		// A session the caller did not start: refused, nothing touched, no card.
		mark = hub.mark()
		prompt(caller, ws1, "trigger-clean-stranger")
		part := hub.toolDone(t, mark, caller.ID, "session_cleanup")
		if part.ToolStatus != backend.ToolFailed || !strings.Contains(part.ToolError, "not in your spawn tree") {
			t.Fatalf("cleanup of a stranger = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		hub.waitIdle(t, mark, caller.ID)
		if len(allTitled("it-stranger-cl")) != 1 {
			t.Fatal("a refused cleanup deleted the stranger")
		}

		// Its own busy delegate: stopped, deleted, marker gone, no card.
		route("trigger-clean-kid", "session_cleanup", mustJSON2(map[string]any{"target": kidID}))
		publish()
		wasBusy := false
		if st, _ := mat.Status(kidID); st == backend.StatusIdle {
			t.Logf("the delegate was already idle; the stop path is covered by the unit tests")
		} else {
			wasBusy = true
		}
		mark = hub.mark()
		prompt(caller, ws1, "trigger-clean-kid")
		part = hub.toolDone(t, mark, caller.ID, "session_cleanup")
		if part.ToolStatus != backend.ToolCompleted || !strings.Contains(part.Output, `"deleted":1`) {
			t.Fatalf("cleanup = %s / %q / %q", part.ToolStatus, part.Output, part.ToolError)
		}
		if wasBusy && !strings.Contains(part.Output, `"stopped":1`) {
			t.Errorf("a running delegate was not reported as stopped: %q", part.Output)
		}
		for _, a := range hub.asks(mark, caller.ID) {
			t.Errorf("a cleanup inside the spawn tree raised a card: %+v", a)
		}
		if got := allTitled("it-child-cl"); len(got) != 0 {
			t.Fatalf("the delegate is still listed: %+v", got)
		}
		if _, ok := oc.SpawnMarks()[kidID]; ok {
			t.Error("the deleted delegate's spawn marker survived")
		}
		var allowed, done bool
		for _, r := range auditRows() {
			if r["tool"] == "session_cleanup" && r["from"] == caller.ID && r["to"] == kidID {
				allowed = allowed || r["decision"] == "allow"
				done = done || r["decision"] == "done"
			}
		}
		if !allowed || !done {
			t.Errorf("audit rows for the cleanup: allow %v done %v: %v", allowed, done, auditRows())
		}
		hub.waitIdle(t, mark, caller.ID)

		// The owner's local deny of the agents class refuses it, in the tree too.
		caller2 := newSession(ws1, "it-caller-cl2", "")
		route("trigger-spawn-cl2", "session_spawn", spawnArgs("it-child-cl2", "child-cl2 first prompt", "inherit"))
		publish()
		mark = hub.mark()
		prompt(caller2, ws1, "trigger-spawn-cl2")
		hub.toolDone(t, mark, caller2.ID, "session_spawn")
		hub.waitIdle(t, mark, caller2.ID)
		kids = allTitled("it-child-cl2")
		if len(kids) != 1 {
			t.Fatalf("child sessions = %d, want 1", len(kids))
		}
		route("trigger-clean-kid2", "session_cleanup", mustJSON2(map[string]any{"target": kids[0].ID}))
		publish()
		setMachineRules(map[string]permrules.Action{"session_spawn": permrules.Deny})
		defer setMachineRules(nil)
		mark = hub.mark()
		prompt(caller2, ws1, "trigger-clean-kid2")
		part = hub.toolDone(t, mark, caller2.ID, "session_cleanup")
		if part.ToolStatus != backend.ToolFailed {
			t.Fatalf("cleanup under a machine deny = %s / %q", part.ToolStatus, part.Output)
		}
		if len(allTitled("it-child-cl2")) != 1 {
			t.Fatal("the delegate was deleted under a machine deny")
		}
	})

	t.Run("transcribe and extract_document: offered to the engine, a card on Ask, the gateway answers", func(t *testing.T) {
		gw := &fakeGateway{models: defaultModels()}
		mc.gateway = shimFor(t, gw)
		defer func() { mc.gateway = nil }()
		if err := os.WriteFile(filepath.Join(dirs["work1"], "rec.mp3"), []byte("fake-mp3"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dirs["work1"], "doc.pdf"), []byte("%PDF-fake"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dirs["work1"], ".env.pdf"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if !oc.Capabilities().GatewayTools {
			t.Fatal("capabilities.gatewayTools is not set")
		}
		hub.setApprove(approveAll)
		caller := newSession(ws1, "it-caller-gateway", "")
		route("trigger-transcribe", "transcribe", mustJSON2(map[string]any{"path": "rec.mp3", "language": "", "model": "", "offset": 0}))
		route("trigger-extract", "extract_document", mustJSON2(map[string]any{"path": "doc.pdf", "pages": "", "model": "", "offset": 0}))
		route("trigger-secret", "extract_document", mustJSON2(map[string]any{"path": ".env.pdf", "pages": "", "model": "", "offset": 0}))
		publish()

		mark := hub.mark()
		prompt(caller, ws1, "trigger-transcribe")
		part := hub.toolDone(t, mark, caller.ID, "transcribe")
		if part.ToolStatus != backend.ToolCompleted || !strings.Contains(part.Output, "hello there") {
			t.Fatalf("transcribe = %s / %q / %q", part.ToolStatus, part.ToolError, part.Output)
		}
		asks := hub.asks(mark, caller.ID)
		if len(asks) != 1 || asks[0].Tool != "transcribe" || !strings.HasPrefix(asks[0].ID, "gp_") {
			t.Fatalf("asks = %+v", asks)
		}
		hub.waitIdle(t, mark, caller.ID)

		mark = hub.mark()
		prompt(caller, ws1, "trigger-extract")
		part = hub.toolDone(t, mark, caller.ID, "extract_document")
		if part.ToolStatus != backend.ToolCompleted || !strings.Contains(part.Output, "[page 1]\n# Title") {
			t.Fatalf("extract_document = %s / %q / %q", part.ToolStatus, part.ToolError, part.Output)
		}
		if n := len(gw.calls("/v1/ocr")); n != 1 {
			t.Errorf("ocr calls = %d", n)
		}
		hub.waitIdle(t, mark, caller.ID)

		// a secrets file is refused with no card and no call
		mark = hub.mark()
		before := len(gw.seen)
		prompt(caller, ws1, "trigger-secret")
		part = hub.toolDone(t, mark, caller.ID, "extract_document")
		if part.ToolStatus != backend.ToolFailed || !strings.Contains(part.ToolError, "holds secrets") {
			t.Fatalf("secrets file = %s / %q / %q", part.ToolStatus, part.ToolError, part.Output)
		}
		if a := hub.asks(mark, caller.ID); len(a) != 0 || len(gw.seen) != before {
			t.Errorf("a secrets file raised %d cards and %d gateway requests", len(a), len(gw.seen)-before)
		}
		hub.waitIdle(t, mark, caller.ID)
	})
}

func mustJSON2(v any) string {
	body, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(body)
}
