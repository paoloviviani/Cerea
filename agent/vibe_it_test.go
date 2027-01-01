package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/mcpserve"
	"galopin/internal/mockllm"
	"galopin/internal/permrules"
	"galopin/internal/policy"
)

// Real vibe-acp against galopin's Vibe engine, with a fake OpenAI-compatible model
// (internal/mockllm) behind a real galopin shim (the path a machine uses): no key, no
// network. Gated on GALOPIN_VIBE_IT=1 and a vibe-acp (GALOPIN_VIBE_BIN, or on PATH).

type vibeRig struct {
	t         *testing.T
	b         runningBackend
	events    <-chan backend.BackendEvent
	work      string
	home      string
	credsPath string
	stateDir  string
	mockURL   string
	requests  func() [][]string
	pol       policy.Policy
	proxy     *shim
	creds     *credentials
}

func vibeITBin(t *testing.T) string {
	t.Helper()
	if os.Getenv("GALOPIN_VIBE_IT") == "" {
		t.Skip("set GALOPIN_VIBE_IT=1 (and have vibe-acp on PATH or in GALOPIN_VIBE_BIN) to run the Vibe engine tests")
	}
	if b := os.Getenv(vibeEnvOverride); b != "" {
		return b
	}
	p, err := exec.LookPath("vibe-acp")
	if err != nil {
		t.Skip("no vibe-acp on PATH and no " + vibeEnvOverride)
	}
	t.Setenv(vibeEnvOverride, p)
	return p
}

func newVibeRig(t *testing.T) *vibeRig {
	t.Helper()
	return newVibeRigPolicy(t, policy.Default())
}

// newVibeRigPolicy is newVibeRig on a machine with this policy.
func newVibeRigPolicy(t *testing.T, pol policy.Policy) *vibeRig {
	t.Helper()
	return newVibeRigWith(t, pol, false)
}

// newVibeRigWith is newVibeRigPolicy with Vibe's own Mistral provider in the config when
// pol keeps the engine's own providers.
func newVibeRigWith(t *testing.T, pol policy.Policy, mistral bool) *vibeRig {
	t.Helper()
	return newVibeRigEfforts(t, pol, mistral, nil)
}

// vibeTempDir is a t.TempDir() for a home Vibe runs in: it leaves read-only folders there (the
// plugin packages it unpacks), which only root can remove as they are.
func vibeTempDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Cleanup(func() { _ = exec.Command("chmod", "-R", "u+rwX", dir).Run() })
	return dir
}

// newVibeRigEfforts is newVibeRigWith whose gateway model declares these thinking levels.
func newVibeRigEfforts(t *testing.T, pol policy.Policy, mistral bool, declared []string) *vibeRig {
	t.Helper()
	vibeITBin(t)
	home := vibeTempDir(t)
	t.Setenv("HOME", home)
	t.Setenv("VIBE_HOME", "")
	t.Setenv("TMPDIR", t.TempDir())
	// Never reach a developer's real keyring (a Mistral key in it could spend money):
	// Vibe gets a keyring that holds and returns nothing. Not stripped by the manifest
	// (only VIBE_, MISTRAL_ and the other provider prefixes are).
	t.Setenv("PYTHON_KEYRING_BACKEND", "keyring.backends.fail.Keyring")

	mock := httptest.NewServer(itModel())
	t.Cleanup(mock.Close)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	shimPort := ln.Addr().(*net.TCPAddr).Port
	stateDir := vibeTempDir(t)
	credsPath := filepath.Join(stateDir, "credentials.json")
	creds := &credentials{Gateway: mock.URL + "/v1", AccessToken: "tok", RefreshToken: "r", ExpiresIn: 3600,
		ObtainedAt: time.Now().Unix(), ShimPort: shimPort, ShimSecret: "it-secret"}
	if err := saveCredentials(credsPath, creds); err != nil {
		t.Fatal(err)
	}
	proxy := newShim(creds, credsPath, statusPathFor(credsPath), shimPort)
	srv := &httptest.Server{Listener: ln, Config: &http.Server{Handler: http.HandlerFunc(proxy.requireLocalAuth(proxy.handler))}}
	srv.Start()
	t.Cleanup(srv.Close)
	if err := writeVibeEngineConfigWith(vibeHomeFor(credsPath), creds, []gatewayModel{{ID: "mock-model", ContextWindow: 32000, SupportedFeatures: []string{"reasoning"}, ReasoningEfforts: declared}}, usualVibeOwn(mistral), pol.VibeSearchAllowed()); err != nil {
		t.Fatal(err)
	}
	r := &vibeRig{t: t, pol: pol, proxy: proxy, work: t.TempDir(), home: vibeHomeFor(credsPath), credsPath: credsPath, creds: creds, stateDir: stateDir, mockURL: mock.URL}
	r.start()
	return r
}

// start (re)starts the backend over the same Vibe home.
func (r *vibeRig) start() {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	r.t.Cleanup(cancel)
	b, err := startVibeBackend(ctx, &runOptions{}, r.credsPath, r.stateDir, r.pol, nil, r.t.Logf)
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { _ = b.Stop() })
	events, err := b.Subscribe(ctx)
	if err != nil {
		r.t.Fatal(err)
	}
	r.b, r.events = b, events
}

func (r *vibeRig) scenario(sc mockllm.Scenario) {
	body, _ := json.Marshal(map[string]any{"scenario": sc})
	resp, err := http.Post(r.mockURL+"/__control/scenario", "application/json", strings.NewReader(string(body)))
	if err != nil {
		r.t.Fatal(err)
	}
	resp.Body.Close()
}

// turn sends a prompt and runs it to idle, answering every ask with decision.
func (r *vibeRig) turn(sessionID, text string, decision backend.Decision) (asks []backend.PermissionRequest, reply string) {
	r.t.Helper()
	return r.turnIn(r.work, sessionID, text, decision)
}

// turnIn is turn for a session of another workspace.
func (r *vibeRig) turnIn(work, sessionID, text string, decision backend.Decision) (asks []backend.PermissionRequest, reply string) {
	r.t.Helper()
	ctx := context.Background()
	if err := r.b.Prompt(ctx, work, sessionID, backend.Prompt{Text: text}); err != nil {
		r.t.Fatal(err)
	}
	deadline := time.After(2 * time.Minute)
	for {
		select {
		case ev := <-r.events:
			if ev.SessionID != sessionID {
				continue
			}
			if os.Getenv("GALOPIN_VIBE_IT_TRACE") != "" {
				e := ev.Event
				line := string(e.Kind) + " " + string(e.Status)
				if e.Part != nil {
					line += fmt.Sprintf(" part type=%s tool=%s status=%s text=%.80q err=%.120q out=%.80q", e.Part.Type, e.Part.Tool, e.Part.ToolStatus, e.Part.Text, e.Part.ToolError, e.Part.Output)
				}
				if e.Request != nil {
					line += fmt.Sprintf(" ask tool=%s title=%.80q", e.Request.Tool, e.Request.Title)
				}
				r.t.Logf("EVENT %s", line)
			}
			switch e := ev.Event; e.Kind {
			case backend.EventPermissionAsked:
				asks = append(asks, *e.Request)
				if err := r.b.ReplyPermission(ctx, work, sessionID, e.Request.ID, decision, ""); err != nil {
					r.t.Errorf("reply: %v", err)
				}
			case backend.EventPart:
				if e.Part != nil && e.Part.Role == "assistant" && e.Part.Type == backend.PartText {
					reply = e.Part.Text
				}
			case backend.EventDelta:
				reply += e.Delta
			case backend.EventStatus:
				if e.Status == backend.StatusIdle {
					return asks, reply
				}
			}
		case <-deadline:
			r.t.Fatal("turn timed out")
		}
	}
}

func (r *vibeRig) classify(ask backend.PermissionRequest) (string, []string) {
	return r.b.(interface {
		NormalizeAsk(backend.PermissionRequest) (string, []string)
	}).NormalizeAsk(ask)
}

func TestVibeEngineModesAreGalopins(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "it"})
	if err != nil {
		t.Fatal(err)
	}
	if sess.ModeID != vibeModeAsk {
		t.Errorf("a new session's mode = %q, want %q", sess.ModeID, vibeModeAsk)
	}
	modes, _ := r.b.Modes(ctx, r.work)
	var ids []string
	for _, m := range modes {
		ids = append(ids, m.ID)
	}
	for _, hidden := range vibeHiddenModes {
		for _, id := range ids {
			if id == hidden {
				t.Errorf("mode %q is offered: %v", hidden, ids)
			}
		}
	}
	if !strings.Contains(strings.Join(ids, ","), vibeModeAsk) {
		t.Errorf("modes = %v, want %q among them", ids, vibeModeAsk)
	}
	for _, hidden := range vibeHiddenModes {
		if _, err := r.b.SetMode(ctx, r.work, sess.ID, hidden); err == nil {
			t.Errorf("SetMode(%s) was accepted", hidden)
		}
	}
	models, _ := r.b.Models(ctx, r.work)
	for _, m := range models {
		if m.ID != "mock-model" {
			t.Errorf("model %q is offered: only the gateway's belong here (%v)", m.ID, models)
		}
	}
	if len(models) == 0 {
		t.Error("no model offered")
	}
}

// A model too small for Vibe's own prompt, first in the list and so the active one, does
// not stop new sessions, also with as much of an AGENTS.md as a session gets.
func TestVibeEngineOpensWithATinyFirstModel(t *testing.T) {
	pol := policy.Default()
	r := newVibeRigPolicy(t, pol)
	rules, err := os.ReadFile("../AGENTS.md")
	if err != nil {
		t.Fatal(err)
	}
	if len(rules) < vibeInstructionsMax {
		rules = []byte(strings.Repeat(string(rules)+"\n", vibeInstructionsMax/len(rules)+1))
	}
	if err := os.WriteFile(filepath.Join(r.work, "AGENTS.md"), rules, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writeVibeEngineConfig(r.home, r.creds, []gatewayModel{{ID: "a-tiny", ContextWindow: 4000}, {ID: "mock-model", ContextWindow: 200000}}); err != nil {
		t.Fatal(err)
	}
	r.start()
	if _, err := r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "it"}); err != nil {
		t.Fatal(err)
	}
}

// A shell command and a file read each ask, classify as bash and read (from the
// matching tool_call, since Vibe's ask carries neither a title nor a kind), and a
// rejected ask does not run the tool.
func TestVibeEngineAsksAndClassifies(t *testing.T) {
	r := newVibeRig(t)
	sess, err := r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "asks"})
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(r.work, "marker.txt")
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_1", Name: "bash", Arguments: `{"command":"echo galopin-sum-result > marker.txt && echo galopin-sum-result"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "galopin-sum-result", Scenario: mockllm.Scenario{Content: []string{"the answer is galopin-sum-result"}, FinishReason: "stop"}}},
	})
	asks, reply := r.turn(sess.ID, "run the sum", backend.DecisionReject)
	if len(asks) == 0 {
		t.Fatalf("Vibe ran a tool without asking (reply %q): the ask floor is not holding", reply)
	}
	key, patterns := r.classify(asks[0])
	t.Logf("ask: tool=%q title=%q class=%q patterns=%v meta=%v", asks[0].Tool, asks[0].Title, key, patterns, asks[0].Metadata)
	if key != "bash" {
		t.Errorf("shell ask class = %q, want bash", key)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("a rejected command ran")
	}

	// allowed once: the tool runs
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_2", Name: "bash", Arguments: `{"command":"echo galopin-second > marker.txt && echo galopin-second"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "galopin-second", Scenario: mockllm.Scenario{Content: []string{"done galopin-second"}, FinishReason: "stop"}}},
	})
	asks, reply = r.turn(sess.ID, "run it again", backend.DecisionOnce)
	if len(asks) == 0 || !strings.Contains(reply, "galopin-second") {
		t.Fatalf("allowed turn: asks=%d reply=%q", len(asks), reply)
	}
	if b, err := os.ReadFile(marker); err != nil || !strings.Contains(string(b), "galopin-second") {
		t.Errorf("the allowed command did not run: %v %q", err, b)
	}

	// a read inside the workspace asks too (Vibe's own default would run it unasked)
	readme := filepath.Join(r.work, "notes.txt")
	if err := os.WriteFile(readme, []byte("read-file-unique-777\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_3", Name: "read_file", Arguments: `{"path":"` + readme + `"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "read-file-unique-777", Scenario: mockllm.Scenario{Content: []string{"read it"}, FinishReason: "stop"}}},
	})
	// (a new session: the mock answers in text once any tool result is in the history)
	sess, err = r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "reads"})
	if err != nil {
		t.Fatal(err)
	}
	asks, _ = r.turn(sess.ID, "read the notes", backend.DecisionOnce)
	if len(asks) == 0 {
		t.Fatal("read_file ran without asking: its default 'always' is not overridden")
	}
	key, patterns = r.classify(asks[0])
	t.Logf("read ask: class=%q patterns=%v", key, patterns)
	if key != "read" || len(patterns) == 0 {
		t.Errorf("read ask class = %q patterns %v, want read with the path", key, patterns)
	}
}

// Vibe runs a short list of read-only commands (cat, ls, head, ...) without asking; the
// floor empties that list, so galopin sees them (its protected paths and secrets rules
// need to).
func TestVibeEngineReadOnlyShellCommandsAsk(t *testing.T) {
	r := newVibeRig(t)
	sess, err := r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "cat"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(r.work, "n.txt"), []byte("cat-file-contents-4242\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_c", Name: "bash", Arguments: `{"command":"cat n.txt"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "cat-file-contents-4242", Scenario: mockllm.Scenario{Content: []string{"saw it"}, FinishReason: "stop"}}},
	})
	asks, reply := r.turn(sess.ID, "cat it", backend.DecisionReject)
	if len(asks) == 0 {
		t.Fatalf("cat ran without asking (reply %q): the shell allowlist is not empty", reply)
	}
	if key, _ := r.classify(asks[0]); key != "bash" {
		t.Errorf("class = %q, want bash", key)
	}

	// a listing outside the workspace carries that mark, as with the other engines
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_l", Name: "bash", Arguments: `{"command":"ls /nonexistent/AGENTS.md 2>/dev/null; echo \"exit: $?\""}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "exit: 2", Scenario: mockllm.Scenario{Content: []string{"none"}, FinishReason: "stop"}}},
	})
	asks, reply = r.turn(sess.ID, "list it", backend.DecisionReject)
	if len(asks) == 0 {
		t.Fatalf("no ask for the listing (reply %q)", reply)
	}
	if class, ro, out := newTestMachine(t, r.b).askClass(r.work, asks[0]); class != "command" || ro || !out {
		t.Errorf("metadata %v: class %q, read-only %v, outside listing %v", asks[0].Metadata, class, ro, out)
	}
}

// A repository's own .vibe/ config is never loaded: it cannot loosen the floor.
func TestVibeEngineIgnoresProjectConfig(t *testing.T) {
	r := newVibeRig(t)
	if err := os.MkdirAll(filepath.Join(r.work, ".vibe"), 0o755); err != nil {
		t.Fatal(err)
	}
	loose := "bypass_tool_permissions = true\nenable_auto_approve = true\n[tools.bash]\npermission = \"always\"\nallowlist = [\"echo\"]\n"
	if err := os.WriteFile(filepath.Join(r.work, ".vibe", "config.toml"), []byte(loose), 0o644); err != nil {
		t.Fatal(err)
	}
	sess, err := r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "proj"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_p", Name: "bash", Arguments: `{"command":"echo project-config"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "project-config", Scenario: mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"}}},
	})
	asks, _ := r.turn(sess.ID, "echo", backend.DecisionOnce)
	if len(asks) == 0 {
		t.Fatal("the repository's .vibe/config.toml made a shell command run without an ask")
	}
}

// List, and reopen after the agent restarts (the lease Vibe keeps on an open session
// must be gone with the old process, and a load must replay the history).
func TestVibeEngineListAndReopenAfterRestart(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "persist"})
	if err != nil {
		t.Fatal(err)
	}
	if _, reply := r.turn(sess.ID, "say hello", backend.DecisionOnce); !strings.Contains(reply, "mock") {
		t.Fatalf("plain turn: reply %q", reply)
	}
	list, err := r.b.ListSessions(ctx, r.work)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, s := range list {
		found = found || s.ID == sess.ID
	}
	if !found {
		t.Fatalf("session %s not listed: %+v", sess.ID, list)
	}

	if err := r.b.Stop(); err != nil {
		t.Fatal(err)
	}
	r.start()
	list, err = r.b.ListSessions(ctx, r.work)
	if err != nil {
		t.Fatal(err)
	}
	found = false
	for _, s := range list {
		found = found || s.ID == sess.ID
	}
	if !found {
		t.Fatalf("after the restart session %s is not listed: %+v", sess.ID, list)
	}
	tr, err := r.b.Transcript(ctx, r.work, sess.ID)
	if err != nil {
		t.Fatalf("reopening after a restart: %v", err)
	}
	var text string
	for _, m := range tr.Messages {
		for _, p := range m.Parts {
			text += p.Text + "\n"
		}
	}
	if !strings.Contains(text, "say hello") || !strings.Contains(text, "mock") {
		t.Errorf("the reopened transcript lacks the history: %q", text)
	}
	if _, reply := r.turn(sess.ID, "and again", backend.DecisionOnce); !strings.Contains(reply, "mock") {
		t.Errorf("a turn after the reopen: reply %q", reply)
	}
}

// The agent process dying under galopin (the supervisor restarts it) must not leave a
// session unopenable: the old process held the session's lease until it was gone.
func TestVibeEngineReopenAfterAgentKilled(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "killed"})
	if err != nil {
		t.Fatal(err)
	}
	r.turn(sess.ID, "say hello", backend.DecisionOnce)
	if n := killVibeAgents(t, r.home); n == 0 {
		t.Skip("could not find the agent process (needs /proc)")
	}
	// the supervisor restarts the agent; the session is opened again by the next prompt
	// (a session/load on the new process, which must not find the old one's lock)
	deadline := time.Now().Add(90 * time.Second)
	var lastErr error
	for {
		if lastErr = r.b.Prompt(ctx, r.work, sess.ID, backend.Prompt{Text: "and again"}); lastErr == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no prompt got through after the agent was killed: %v", lastErr)
		}
		time.Sleep(time.Second)
	}
	for end := time.After(time.Minute); ; {
		select {
		case ev := <-r.events:
			if ev.SessionID == sess.ID && ev.Event.Kind == backend.EventStatus && ev.Event.Status == backend.StatusIdle {
				tr, err := r.b.Transcript(ctx, r.work, sess.ID)
				if err != nil {
					t.Fatal(err)
				}
				if len(tr.Messages) < 2 {
					t.Errorf("the transcript after the reopen has %d messages", len(tr.Messages))
				}
				return
			}
		case <-end:
			t.Fatal("the turn after the reopen did not finish")
		}
	}
}

// killVibeAgents SIGKILLs every process whose environment names this Vibe home.
func killVibeAgents(t *testing.T, home string) int {
	t.Helper()
	entries, _ := filepath.Glob("/proc/[0-9]*/environ")
	n := 0
	for _, e := range entries {
		env, err := os.ReadFile(e)
		if err != nil || !strings.Contains(string(env), "VIBE_HOME="+home+"\x00") {
			continue
		}
		var pid int
		if _, err := fmt.Sscanf(filepath.Base(filepath.Dir(e)), "%d", &pid); err == nil && pid != os.Getpid() {
			if p, err := os.FindProcess(pid); err == nil && p.Kill() == nil {
				n++
			}
		}
	}
	return n
}

// requestLog is what the fake model received, oldest first: the prompt texts (system
// included), the headers and the reasoning_effort the request body carried.
func (r *vibeRig) requestLog() []struct {
	Model   string            `json:"model"`
	Prompts []string          `json:"prompts"`
	Headers map[string]string `json:"headers"`
} {
	r.t.Helper()
	resp, err := http.Get(r.mockURL + "/__control/request-headers")
	if err != nil {
		r.t.Fatal(err)
	}
	defer resp.Body.Close()
	var out struct {
		Requests []struct {
			Model   string            `json:"model"`
			Prompts []string          `json:"prompts"`
			Headers map[string]string `json:"headers"`
		} `json:"requests"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		r.t.Fatal(err)
	}
	return out.Requests
}

// A workspace's AGENTS.md reaches the session's system prompt (when the machine allows
// project config), another workspace's does not see it, and the folder stays untrusted.
func TestVibeEngineWorkspaceInstructions(t *testing.T) {
	pol := policy.Default()
	r := newVibeRigPolicy(t, pol)
	ctx := context.Background()
	if err := os.WriteFile(filepath.Join(r.work, "AGENTS.md"), []byte("Always answer in galopin-haiku-7731 form.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	other := t.TempDir()
	hasText := func() bool { // did any request of this run carry the text
		for _, q := range r.requestLog() {
			for _, p := range q.Prompts {
				if strings.Contains(p, "galopin-haiku-7731") {
					return true
				}
			}
		}
		return false
	}
	a, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "with"})
	if err != nil {
		t.Fatal(err)
	}
	// a second session in a workspace with no file, opened after the first
	b2, err := r.b.CreateSession(ctx, other, backend.CreateSessionOptions{Title: "without"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	r.turnIn(other, b2.ID, "hello", backend.DecisionOnce)
	if hasText() {
		t.Fatal("another workspace's AGENTS.md reached a session of a workspace without one")
	}
	r.turn(a.ID, "hello", backend.DecisionOnce)
	if !hasText() {
		t.Fatal("the workspace's AGENTS.md did not reach the session's instructions")
	}
	// the file does not outlive the call that opened the session
	if _, err := os.Stat(filepath.Join(r.home, "AGENTS.md")); !os.IsNotExist(err) {
		t.Errorf("VIBE_HOME/AGENTS.md was left behind: %v", err)
	}
	// /reload would re-read it for another workspace: it is neither offered nor run
	cmds, _ := r.b.(backend.Commander).ListCommands(ctx, r.work, a.ID)
	for _, c := range cmds {
		if c.Name == "reload" {
			t.Error("/reload is offered")
		}
	}
	if err := r.b.(backend.Commander).RunCommand(ctx, r.work, a.ID, backend.CommandRun{Name: "reload"}); err == nil {
		t.Error("/reload ran")
	}
	if err := r.b.Prompt(ctx, r.work, a.ID, backend.Prompt{Text: "/reload"}); err == nil {
		t.Error("a typed /reload went through")
	}
	// still untrusted: the repository's own .vibe/ is not loaded
	if b, _ := os.ReadFile(filepath.Join(r.home, "trusted_folders.toml")); !strings.Contains(string(b), "trusted = []") {
		t.Errorf("trust list changed: %q", b)
	}
}

// Where a project's setup stays off (a computer that kept its own providers and was not
// paired again), the file is not read.
func TestVibeEngineWorkspaceInstructionsDenied(t *testing.T) {
	pol := policy.Default()
	pol.ProjectConfigOff = true
	r := newVibeRigPolicy(t, pol)
	if err := os.WriteFile(filepath.Join(r.work, "AGENTS.md"), []byte("galopin-denied-4419\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	sess, err := r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "denied"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	r.turn(sess.ID, "hello", backend.DecisionOnce)
	for _, q := range r.requestLog() {
		for _, p := range q.Prompts {
			if strings.Contains(p, "galopin-denied-4419") {
				t.Fatal("AGENTS.md was read although project config is denied")
			}
		}
	}
}

// Vibe's own /compact runs as a turn: the Compact capability is on, the compaction reaches
// the model (a summarising request), and the session still answers afterwards.
func TestVibeEngineCompact(t *testing.T) {
	r := newVibeRig(t)
	if !r.b.Capabilities().Compact {
		t.Fatal("the compact capability is off for Vibe")
	}
	ctx := context.Background()
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "compact"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"first answer galopin-pre-compact"}, FinishReason: "stop"})
	r.turn(sess.ID, "remember the number 41", backend.DecisionOnce)
	before := len(r.requestLog())
	r.scenario(mockllm.Scenario{Content: []string{"SUMMARY galopin-compact-summary"}, FinishReason: "stop"})
	compactor, ok := r.b.(backend.Compactor)
	if !ok {
		t.Fatal("the backend is no Compactor")
	}
	if err := compactor.Compact(ctx, r.work, sess.ID); err != nil {
		t.Fatal(err)
	}
	waitIdle(t, r, sess.ID)
	if after := len(r.requestLog()); after <= before {
		t.Fatalf("compaction made no model request (%d before, %d after)", before, after)
	}
	r.scenario(mockllm.Scenario{Content: []string{"still here"}, FinishReason: "stop"})
	if _, reply := r.turn(sess.ID, "are you there", backend.DecisionOnce); !strings.Contains(reply, "still here") {
		t.Fatalf("the session did not answer after compaction: %q", reply)
	}
}

// waitIdle waits for the session's turn (started by something other than r.turn) to end.
func waitIdle(t *testing.T, r *vibeRig, sessionID string) {
	t.Helper()
	deadline := time.After(2 * time.Minute)
	for {
		select {
		case ev := <-r.events:
			if ev.SessionID == sessionID && ev.Event.Kind == backend.EventStatus && ev.Event.Status == backend.StatusIdle {
				return
			}
		case <-deadline:
			t.Fatal("the turn did not end")
		}
	}
}

// Cerea's effort selector reaches the model: Vibe's thinking level goes out as the
// request's reasoning_effort, the default sends none, and a new session (and a restarted
// agent) starts on the default although Vibe keeps the last level set per model.
func TestVibeEngineEfforts(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	if !r.b.Capabilities().Efforts {
		t.Fatal("the efforts capability is off for Vibe")
	}
	setter := r.b.(backend.EffortSetter)
	// a prompt that is the probe itself: Vibe's background title request only quotes it
	effortOf := func(probe string) string {
		log := r.requestLog()
		for i := len(log) - 1; i >= 0; i-- {
			if slices.Contains(log[i].Prompts, probe) {
				return log[i].Headers["x-body-reasoning-effort"]
			}
		}
		t.Fatal("no request of the probe turn")
		return ""
	}
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "effort"})
	if err != nil {
		t.Fatal(err)
	}
	models, err := r.b.Models(ctx, r.work)
	if err != nil {
		t.Fatal(err)
	}
	var offered []string
	for _, m := range models {
		if m.ID == "mock-model" {
			offered = m.Efforts
		}
	}
	if strings.Join(offered, ",") != "low,medium,high" {
		t.Fatalf("Cerea is offered %v", offered)
	}
	r.turn(sess.ID, "effort-probe default", backend.DecisionOnce)
	if got := effortOf("effort-probe default"); got != "" {
		t.Fatalf("the default sent reasoning_effort %q", got)
	}
	got, err := setter.SetEffort(ctx, r.work, sess.ID, "high")
	if err != nil || got.Effort != "high" {
		t.Fatalf("SetEffort: %v %+v", err, got)
	}
	r.turn(sess.ID, "effort-probe high", backend.DecisionOnce)
	if got := effortOf("effort-probe high"); got != "high" {
		t.Fatalf("reasoning_effort = %q, want high", got)
	}
	// Vibe keeps "high" for this model now: a new session still starts on the default
	other, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "effort2"})
	if err != nil {
		t.Fatal(err)
	}
	r.turn(other.ID, "effort-probe fresh", backend.DecisionOnce)
	if got := effortOf("effort-probe fresh"); got != "" {
		t.Fatalf("a new session inherited reasoning_effort %q from another", got)
	}
	// back to the model's default on the first session
	if _, err := setter.SetEffort(ctx, r.work, sess.ID, ""); err != nil {
		t.Fatal(err)
	}
	r.turn(sess.ID, "effort-probe cleared", backend.DecisionOnce)
	if got := effortOf("effort-probe cleared"); got != "" {
		t.Fatalf("cleared effort sent %q", got)
	}
	if _, err := setter.SetEffort(ctx, r.work, sess.ID, "extreme"); err == nil {
		t.Fatal("an unoffered level was accepted")
	}
}

// A model declaring its levels offers exactly those, "max" reaches the wire, and a
// level it lacks is refused.
func TestVibeEngineDeclaredEfforts(t *testing.T) {
	r := newVibeRigEfforts(t, policy.Default(), false, []string{"low", "high", "max"})
	ctx := context.Background()
	setter := r.b.(backend.EffortSetter)
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "declared"})
	if err != nil {
		t.Fatal(err)
	}
	models, err := r.b.Models(ctx, r.work)
	if err != nil {
		t.Fatal(err)
	}
	var offered []string
	for _, m := range models {
		if m.ID == "mock-model" {
			offered = m.Efforts
		}
	}
	if strings.Join(offered, ",") != "low,high,max" {
		t.Fatalf("Cerea is offered %v", offered)
	}
	if _, err := setter.SetEffort(ctx, r.work, sess.ID, "medium"); err == nil {
		t.Fatal("a level the model lacks was accepted")
	}
	for _, level := range []string{"low", "high", "max"} {
		if _, err := setter.SetEffort(ctx, r.work, sess.ID, level); err != nil {
			t.Fatal(err)
		}
		probe := "effort-probe " + level
		r.turn(sess.ID, probe, backend.DecisionOnce)
		got, found := "", false
		for _, q := range r.requestLog() {
			if slices.Contains(q.Prompts, probe) {
				got, found = q.Headers["x-body-reasoning-effort"], true
			}
		}
		if !found || got != level {
			t.Fatalf("reasoning_effort = %q (request seen: %v), want %s", got, found, level)
		}
	}
}

// galopin's ask_user tool reaches a Vibe session over MCP: the model calls it, the person
// gets a question card (question.asked), their answer comes back to the model as the
// tool's result, and Vibe did not ask permission for the call first.
// askUserProgram is how Vibe 3.2.9's model calls an MCP tool: a run_typescript program
// (MCP tools are "programmatic" there, found with search_tool_functions).
var askUserProgram = func() string {
	b, _ := json.Marshal(map[string]string{"code": "async function main() {\n  const r = await tools.mcp_galopin.ask_user({ questions: [{ question: 'Which database?', header: 'DB', options: [{ label: 'sqlite', description: 'simple' }, { label: 'postgres' }] }] });\n  return r;\n}"})
	return string(b)
}()

func TestVibeEngineAskUser(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	host, ok := r.b.(backend.MCPHost)
	if !ok || !host.MCPCapable() {
		t.Fatal("Vibe is not offered galopin's MCP tools")
	}
	if !r.b.Capabilities().Questions {
		t.Fatal("the questions capability is off for Vibe")
	}
	qh := r.b.(backend.QuestionHost)
	var answered [][]string
	srv := mcpserve.New(mcpTools, func(ctx context.Context, session, tool string, args json.RawMessage) (string, error) {
		if tool != "ask_user" {
			return "", errors.New("unexpected tool " + tool)
		}
		qs, err := parseAskUser(args)
		if err != nil {
			return "", err
		}
		answered, err = qh.AskQuestions(ctx, r.work, session, qs)
		if err != nil {
			return "", err
		}
		return "The person answered: " + strings.Join(answered[0], ","), nil
	}, "test")
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() { _ = r.b.Stop(); ts.Close() })
	host.SetMCPIssuer(&mcpGate{srv: srv, base: ts.URL})

	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "ask"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_q", Name: "run_typescript", Arguments: askUserProgram}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "The person answered", Scenario: mockllm.Scenario{Content: []string{"going with their answer"}, FinishReason: "stop"}}},
	})
	if err := r.b.Prompt(ctx, r.work, sess.ID, backend.Prompt{Text: "set it up"}); err != nil {
		t.Fatal(err)
	}
	var asked *backend.Event
	var permissionAsks int
	deadline := time.After(2 * time.Minute)
	for asked == nil {
		select {
		case ev := <-r.events:
			if ev.SessionID != sess.ID {
				continue
			}
			switch ev.Event.Kind {
			case backend.EventQuestionAsked:
				e := ev.Event
				asked = &e
			case backend.EventPermissionAsked:
				permissionAsks++
				t.Logf("permission ask for %q", ev.Event.Request.Tool)
				_ = r.b.ReplyPermission(ctx, r.work, sess.ID, ev.Event.Request.ID, backend.DecisionOnce, "")
			}
		case <-deadline:
			t.Fatal("no question card")
		}
	}
	if permissionAsks != 0 {
		t.Errorf("Vibe asked permission %d time(s) before galopin's own question tool", permissionAsks)
	}
	if len(asked.Questions) != 1 || asked.Questions[0].Question != "Which database?" || len(asked.Questions[0].Options) != 2 {
		t.Fatalf("question = %+v", asked.Questions)
	}
	if err := r.b.(backend.Asker).ReplyQuestion(ctx, r.work, sess.ID, asked.QuestionRequestID, [][]string{{"postgres"}}); err != nil {
		t.Fatal(err)
	}
	for done := false; !done; {
		select {
		case ev := <-r.events:
			if ev.SessionID == sess.ID && ev.Event.Kind == backend.EventStatus && ev.Event.Status == backend.StatusIdle {
				done = true
			}
		case <-deadline:
			t.Fatal("the turn did not end")
		}
	}
	if len(answered) != 1 || answered[0][0] != "postgres" {
		t.Fatalf("the tool saw %v", answered)
	}
	found := false
	for _, q := range r.requestLog() {
		found = found || strings.Contains(q.Headers["x-body-last-tool-result"], "The person answered: postgres")
	}
	if !found {
		t.Error("the person's answer never reached the model as the tool result")
	}
}

// A message sent while Vibe's turn runs is queued (Vibe has no steering), announced, and
// sent when the turn ends: both get answered, in order.
func TestVibeEngineQueuesFollowUps(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	if !r.b.Capabilities().Queue {
		t.Fatal("the queue capability is off")
	}
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "queue"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"slow ", "answer ", "to ", "queue-probe ", "one"}, ChunkDelayMs: 400, FinishReason: "stop"})
	if err := r.b.Prompt(ctx, r.work, sess.ID, backend.Prompt{Text: "queue-probe first"}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond) // the first turn is running
	if err := r.b.Prompt(ctx, r.work, sess.ID, backend.Prompt{Text: "queue-probe second", ClientMessageID: "q2"}); err != nil {
		t.Fatalf("a follow-up mid-turn was refused: %v", err)
	}
	var sawQueue bool
	idles := 0
	users := []string{}
	deadline := time.After(2 * time.Minute)
	for idles < 2 {
		select {
		case ev := <-r.events:
			if ev.SessionID != sess.ID {
				continue
			}
			switch e := ev.Event; e.Kind {
			case backend.EventQueue:
				if len(e.Queued) == 1 && e.Queued[0].ID == "q2" && e.Queued[0].Text == "queue-probe second" {
					sawQueue = true
				}
			case backend.EventPart:
				if e.Part != nil && e.Part.Role == "user" && e.Part.Type == backend.PartText &&
					(len(users) == 0 || users[len(users)-1] != e.Part.Text) { // a part is announced again as it settles
					users = append(users, e.Part.Text)
				}
			case backend.EventStatus:
				if e.Status == backend.StatusIdle {
					idles++
				}
			}
		case <-deadline:
			t.Fatalf("both turns did not finish (idle %d)", idles)
		}
	}
	if !sawQueue {
		t.Error("no queue event named the waiting message")
	}
	if len(users) != 2 || users[0] != "queue-probe first" || users[1] != "queue-probe second" {
		t.Errorf("user messages in order = %q", users)
	}
	n := 0
	for _, q := range r.requestLog() {
		if strings.Contains(strings.Join(q.Prompts, " "), "queue-probe second") {
			n++
		}
	}
	if n == 0 {
		t.Error("the queued message never reached the model")
	}
}

// Vibe sends its session id on every model call (x-affinity), so the proxy can tag the
// gateway's usage with the exact session: per-session cost, as for opencode.
func TestVibeEngineModelCallsCarryTheSessionForCost(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	r.proxy.setSessionTag(func(id string) string { return "tag:" + id })
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "cost"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	r.turn(sess.ID, "cost-probe", backend.DecisionOnce)
	tagged := 0
	for _, q := range r.requestLog() {
		if q.Headers["x-pystino-tag"] == "tag:"+sess.ID {
			tagged++
		}
	}
	if tagged == 0 {
		t.Fatalf("no model call carried the session's tag (headers of the last: %v)", r.requestLog()[len(r.requestLog())-1].Headers)
	}
}

// A level set in one session does not reach another live session on the same model
// (Vibe persists the last level per model in its config).
func TestVibeEngineEffortDoesNotLeakBetweenLiveSessions(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	a, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "A"})
	if err != nil {
		t.Fatal(err)
	}
	b2, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "B"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	setter := r.b.(backend.EffortSetter)
	if _, err := setter.SetEffort(ctx, r.work, a.ID, "high"); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ id, probe, want string }{{b2.ID, "leak-probe-b", ""}, {a.ID, "leak-probe-a", "high"}} {
		r.turn(c.id, c.probe, backend.DecisionOnce)
		got := "?"
		for _, q := range r.requestLog() {
			// not the title request, which quotes the probe and may come after the answer
			if slices.Contains(q.Prompts, c.probe) {
				got = q.Headers["x-body-reasoning-effort"]
			}
		}
		if got != c.want {
			t.Errorf("%s: reasoning_effort %q, want %q", c.probe, got, c.want)
		}
	}
}

// userMessageIDs are the ids of a session's user messages, oldest first, and its assistant ones.
func transcriptIDs(t *testing.T, r *vibeRig, sessionID string) (users, assistants []string, texts map[string]string) {
	t.Helper()
	tr, err := r.b.Transcript(context.Background(), r.work, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	texts = map[string]string{}
	for _, e := range tr.Messages {
		for _, p := range e.Parts {
			if p.Type == backend.PartText {
				texts[e.Message.ID] += p.Text
			}
		}
		if e.Message.Role == "user" {
			users = append(users, e.Message.ID)
		} else {
			assistants = append(assistants, e.Message.ID)
		}
	}
	return
}

// Vibe's rewind: the capabilities are on (Revert, RevertFiles, no Unrevert), a rollback to a
// user message removes it and what followed, restores the file the later turn wrote, and the
// session answers afterwards without the rolled-back turn in its context.
func TestVibeEngineRevertRollsBackHistoryAndFiles(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	caps := r.b.Capabilities()
	if !caps.Revert || !caps.RevertFiles || caps.Unrevert {
		t.Fatalf("caps: revert %v files %v unrevert %v", caps.Revert, caps.RevertFiles, caps.Unrevert)
	}
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "revert"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"first answer"}, FinishReason: "stop"})
	r.turn(sess.ID, "first prompt", backend.DecisionOnce)
	target := filepath.Join(r.work, "made-in-turn-two.txt")
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "w1", Name: "write_file", Arguments: `{"path":"` + target + `","content":"turn two wrote this\n"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "turn two wrote", Scenario: mockllm.Scenario{Content: []string{"second answer galopin-second-marker"}, FinishReason: "stop"}}},
	})
	r.turn(sess.ID, "second prompt", backend.DecisionOnce)
	if _, err := os.Stat(target); err != nil {
		t.Fatalf("the second turn did not write its file: %v", err)
	}
	users, _, _ := transcriptIDs(t, r, sess.ID)
	if len(users) != 2 {
		t.Fatalf("user messages before the rollback: %v (a Vibe echo must not duplicate them)", users)
	}
	// the preview names the file and changes nothing
	files, err := r.b.(backend.RevertPreviewer).RevertPreview(ctx, r.work, sess.ID, users[1])
	if err != nil || !slices.Equal(files, []string{"made-in-turn-two.txt"}) {
		t.Fatalf("preview = %v %v", files, err)
	}
	if _, err := os.Stat(target); err != nil {
		t.Fatalf("the preview touched the file: %v", err)
	}
	if after, _, _ := transcriptIDs(t, r, sess.ID); !slices.Equal(after, users) {
		t.Fatalf("the preview changed the transcript: %v, was %v", after, users)
	}
	rv := r.b.(backend.Reverter)
	if err := rv.Revert(ctx, r.work, sess.ID, users[1]); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Errorf("the file the rolled-back turn wrote is still there: %v", err)
	}
	users, _, texts := transcriptIDs(t, r, sess.ID)
	if len(users) != 1 || strings.Contains(strings.Join(mapValues(texts), " "), "second") {
		t.Fatalf("the transcript still holds the rolled-back turn: %v %v", users, texts)
	}
	if err := rv.Unrevert(ctx, r.work, sess.ID); !errors.Is(err, backend.ErrUnrevertUnsupported) {
		t.Errorf("unrevert = %v", err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"third answer"}, FinishReason: "stop"})
	r.turn(sess.ID, "third prompt", backend.DecisionOnce)
	for _, q := range r.requestLog() {
		if strings.Contains(strings.Join(q.Prompts, " "), "third prompt") && strings.Contains(strings.Join(q.Prompts, " "), "second prompt") {
			t.Error("the rolled-back prompt is still in the model's context")
		}
	}
	// a restart of the agent reloads the same shortened history, with Vibe's own ids
	_ = r.b.Stop()
	killVibeAgents(t, r.home)
	r.start()
	users2, _, _ := transcriptIDs(t, r, sess.ID)
	if len(users2) != 2 {
		t.Fatalf("after a restart: %v", users2)
	}
	if err := r.b.(backend.Reverter).Revert(ctx, r.work, sess.ID, users2[1]); err != nil {
		t.Fatalf("a reloaded session cannot be rolled back: %v", err)
	}
}

func mapValues(m map[string]string) []string {
	var out []string
	for _, v := range m {
		out = append(out, v)
	}
	return out
}

// A subagent Vibe starts (a run_typescript program calling agents.spawn) is a "task" card
// on the parent's transcript, with a child session that Children lists and that carries the
// task as its prompt.
func TestVibeEngineSubagentIsACardAndAChildSession(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	if !r.b.Capabilities().Children {
		t.Fatal("the children capability is off")
	}
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "sub"})
	if err != nil {
		t.Fatal(err)
	}
	code, _ := json.Marshal(map[string]string{"code": "async function main() {\n  const r = await tools.agents.spawn({ name: 'scout', instructions: 'You are a scout.', message: 'galopin-child-task look around' });\n  return r;\n}"})
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "s1", Name: "run_typescript", Arguments: string(code)}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "\"type\":\"success\"", Scenario: mockllm.Scenario{Content: []string{"delegated"}, FinishReason: "stop"}}},
	})
	r.turn(sess.ID, "delegate it", backend.DecisionOnce)
	tr, err := r.b.Transcript(ctx, r.work, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	var card *backend.Part
	for _, e := range tr.Messages {
		for i, p := range e.Parts {
			if p.Type == backend.PartTool && p.Tool == "task" && p.SubtaskSessionID != "" && card == nil {
				card = &e.Parts[i]
			}
		}
	}
	if card == nil || card.SubtaskSessionID == "" {
		for _, e := range tr.Messages {
			for _, p := range e.Parts {
				t.Logf("PART %s tool=%q title=%q status=%s sub=%q input=%v", p.Type, p.Tool, p.Title, p.ToolStatus, p.SubtaskSessionID, p.Input)
			}
		}
		t.Fatalf("no task card with a child session on the parent")
	}
	if got := card.Input["prompt"]; got != "galopin-child-task look around" {
		t.Errorf("card input = %v", card.Input)
	}
	kids, err := r.b.(backend.Childrener).Children(ctx, r.work, sess.ID)
	if err != nil || len(kids) != 1 || kids[0].ID != card.SubtaskSessionID || kids[0].ParentID != sess.ID {
		t.Fatalf("children = %+v, %v", kids, err)
	}
	if kids[0].Status != backend.StatusIdle {
		t.Errorf("the child is still %s after the parent's turn ended", kids[0].Status)
	}
	ctr, err := r.b.Transcript(ctx, r.work, kids[0].ID)
	if err != nil || len(ctr.Messages) == 0 || !strings.Contains(ctr.Messages[0].Parts[0].Text, "galopin-child-task") {
		t.Fatalf("child transcript = %+v, %v", ctr, err)
	}
	// the child is never listed as a top-level session
	list, _ := r.b.ListSessions(ctx, r.work)
	for _, s := range list {
		if s.ID == kids[0].ID {
			t.Error("the subagent is listed as a session of its own")
		}
	}
}

// Fork: a new session with a copy of the history up to a turn; the later turn is not in it,
// and it answers on its own.
func TestVibeEngineForkCopiesTheHistoryUpToATurn(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	if !r.b.Capabilities().Fork {
		t.Fatal("the fork capability is off")
	}
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "src"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"answer"}, FinishReason: "stop"})
	r.turn(sess.ID, "fork-first", backend.DecisionOnce)
	r.turn(sess.ID, "fork-second", backend.DecisionOnce)
	_, asst, _ := transcriptIDs(t, r, sess.ID)
	forker := r.b.(backend.Forker)
	child, err := forker.Fork(ctx, r.work, sess.ID, asst[0], "Fork: src")
	if err != nil {
		t.Fatal(err)
	}
	if child.ID == sess.ID || child.Title != "Fork: src" {
		t.Fatalf("fork = %+v", child)
	}
	users, _, texts := transcriptIDs(t, r, child.ID)
	if len(users) != 1 || !strings.Contains(strings.Join(mapValues(texts), " "), "fork-first") || strings.Contains(strings.Join(mapValues(texts), " "), "fork-second") {
		t.Fatalf("the fork holds %v %v, want only the first turn", users, texts)
	}
	r.turn(child.ID, "fork-third", backend.DecisionOnce)
	// the whole session when no turn follows the message
	whole, err := forker.Fork(ctx, r.work, sess.ID, asst[1], "Fork: all")
	if err != nil {
		t.Fatal(err)
	}
	if u, _, _ := transcriptIDs(t, r, whole.ID); len(u) != 2 {
		t.Fatalf("a fork from the last turn holds %d user messages, want 2", len(u))
	}
	// the source is untouched
	if u, _, _ := transcriptIDs(t, r, sess.ID); len(u) != 2 {
		t.Fatalf("the source lost messages: %v", u)
	}
}

// A rewind that would restore a file through a symlink the workspace now holds is refused
// before Vibe is asked to do it: the file the link points at (a temp HOME's .bashrc) is never
// touched, and the history stays as it was.
func TestVibeEngineRevertNeverRestoresThroughASymlink(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "link"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"first"}, FinishReason: "stop"})
	r.turn(sess.ID, "link first", backend.DecisionOnce)
	target := filepath.Join(r.work, "linked.txt")
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "w1", Name: "write_file", Arguments: `{"path":"` + target + `","content":"turn two\n"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "turn two", Scenario: mockllm.Scenario{Content: []string{"done"}, FinishReason: "stop"}}},
	})
	r.turn(sess.ID, "link second", backend.DecisionOnce)
	bashrc := filepath.Join(t.TempDir(), ".bashrc")
	if err := os.WriteFile(bashrc, []byte("keep me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(bashrc, target); err != nil {
		t.Skip("no symlinks")
	}
	users, _, _ := transcriptIDs(t, r, sess.ID)
	err = r.b.(backend.Reverter).Revert(ctx, r.work, sess.ID, users[1])
	if err == nil {
		t.Fatal("a rollback through a symlink was done")
	}
	t.Logf("refused: %v", err)
	if b, _ := os.ReadFile(bashrc); string(b) != "keep me\n" {
		t.Fatalf("the file behind the link was written: %q", b)
	}
	if u, _, _ := transcriptIDs(t, r, sess.ID); len(u) != 2 {
		t.Fatalf("the history changed: %v", u)
	}
}

// A fork keeps Vibe's entry ids, so rewinding and forking inside a fork, to a message copied
// from the parent, work.
func TestVibeEngineForkSupportsRevertAndForkOnCopiedMessages(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	sess, _ := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "src"})
	r.scenario(mockllm.Scenario{Content: []string{"answer"}, FinishReason: "stop"})
	for _, p := range []string{"fk-one", "fk-two", "fk-three"} {
		r.turn(sess.ID, p, backend.DecisionOnce)
	}
	_, asst, _ := transcriptIDs(t, r, sess.ID)
	forker := r.b.(backend.Forker)
	child, err := forker.Fork(ctx, r.work, sess.ID, asst[1], "Fork: src") // one and two
	if err != nil {
		t.Fatal(err)
	}
	users, asst2, _ := transcriptIDs(t, r, child.ID)
	if len(users) != 2 {
		t.Fatalf("fork holds %v", users)
	}
	// rewind the fork to a message copied from the parent
	if err := r.b.(backend.Reverter).Revert(ctx, r.work, child.ID, users[1]); err != nil {
		t.Fatalf("revert on a copied message of a fork: %v", err)
	}
	if u, _, _ := transcriptIDs(t, r, child.ID); len(u) != 1 {
		t.Fatalf("after the rollback: %v", u)
	}
	// and a fork of the fork
	grand, err := forker.Fork(ctx, r.work, child.ID, asst2[0], "Fork: fork")
	if err != nil {
		t.Fatalf("fork of a fork: %v", err)
	}
	r.turn(grand.ID, "fk-four", backend.DecisionOnce)
	if u, _, _ := transcriptIDs(t, r, grand.ID); len(u) != 2 {
		t.Fatalf("grandchild = %v", u)
	}
}

// Vibe's own Mistral provider (`--allow-opencode-provider` on a Vibe machine) with no Mistral
// sign-in: a config that still lists the own models (a failed refresh left it) offers none in
// the real Vibe, and one cannot be picked. HOME is a temp dir with no ~/.vibe, and the rig
// gives Vibe a keyring that holds nothing (PYTHON_KEYRING_BACKEND), so a developer's real
// one is never reached. With a sign-in: TestVibeEngineOwnAndGatewayModelsOfOneName.
func TestVibeEngineOwnModelsNeedASignIn(t *testing.T) {
	pol := policy.Default()
	pol.AllowEngineProviders = boolPtr(true)
	r := newVibeRigWith(t, pol, true)
	ctx := context.Background()
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "mistral"})
	if err != nil {
		t.Fatal(err)
	}
	models, err := r.b.Models(ctx, r.work)
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 1 || models[0].ID != "mock-model" || models[0].ProviderID != policy.GatewayProviderID {
		t.Errorf("models = %+v, want the gateway's only", models)
	}
	_, err = r.b.SetModel(ctx, r.work, sess.ID, "mistral-large-4-0")
	if err == nil {
		t.Error("a model of the Mistral account was accepted with no sign-in")
	}
	t.Logf("picking one: %v", err)
}

// A delete is for good: after a restart of the agent the session is not listed. Covers a
// live session with turns, a compacted one, one never prompted, one the new process does
// not hold, and an id Vibe has never heard of.
func TestVibeEngineDeletedSessionsStayDeleted(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	create := func(title, prompt string) string {
		s, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: title})
		if err != nil {
			t.Fatal(err)
		}
		if prompt != "" {
			if _, reply := r.turn(s.ID, prompt, backend.DecisionOnce); !strings.Contains(reply, "mock") {
				t.Fatalf("%s: reply %q", title, reply)
			}
		}
		return s.ID
	}
	listed := func() map[string]bool {
		list, err := r.b.ListSessions(ctx, r.work)
		if err != nil {
			t.Fatal(err)
		}
		ids := map[string]bool{}
		for _, s := range list {
			ids[s.ID] = true
		}
		return ids
	}
	restart := func() {
		if err := r.b.Stop(); err != nil {
			t.Fatal(err)
		}
		r.start()
	}
	del := func(id string) {
		if err := r.b.DeleteSession(ctx, r.work, id); err != nil {
			t.Fatalf("delete %s: %v", id, err)
		}
	}

	live := create("live", "say hello")
	compacted := create("compacted", "say hello again")
	if err := r.b.(backend.Compactor).Compact(ctx, r.work, compacted); err != nil {
		t.Fatal(err)
	}
	waitIdle(t, r, compacted)
	r.turn(compacted, "after compaction", backend.DecisionOnce)
	empty := create("never prompted", "")
	later := create("deleted after a restart", "say hi")

	// Restart first so every one of them is saved and listed, then delete some live
	// (reopened) and one the new process has not opened.
	restart()
	before := listed()
	for _, id := range []string{live, compacted, later} {
		if !before[id] {
			t.Fatalf("%s not listed before the delete: %v", id, before)
		}
	}
	for _, id := range []string{live, compacted} {
		if _, err := r.b.Transcript(ctx, r.work, id); err != nil {
			t.Fatal(err)
		}
	}
	del(live)
	del(compacted)
	del(empty)
	del(later)
	del("0d3a1b7c-1111-2222-3333-444455556666")
	restart()
	after := listed()
	for name, id := range map[string]string{"live": live, "compacted": compacted, "never prompted": empty, "not held": later} {
		if after[id] {
			t.Errorf("%s: %s is listed again", name, id)
		}
	}
}

// The same for sessions this process created and still holds, deleted without a restart in
// between.
func TestVibeEngineDeletingALiveSessionStaysDeleted(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	var ids []string
	for _, prompt := range []string{"say hello", ""} {
		s, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if prompt != "" {
			r.turn(s.ID, prompt, backend.DecisionOnce)
		}
		ids = append(ids, s.ID)
	}
	compacted, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	r.turn(compacted.ID, "remember 41", backend.DecisionOnce)
	if err := r.b.(backend.Compactor).Compact(ctx, r.work, compacted.ID); err != nil {
		t.Fatal(err)
	}
	waitIdle(t, r, compacted.ID)
	r.turn(compacted.ID, "still there", backend.DecisionOnce)
	ids = append(ids, compacted.ID)
	for _, id := range ids {
		if err := r.b.DeleteSession(ctx, r.work, id); err != nil {
			t.Fatalf("delete %s: %v", id, err)
		}
	}
	if err := r.b.Stop(); err != nil {
		t.Fatal(err)
	}
	r.start()
	list, err := r.b.ListSessions(ctx, r.work)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 0 {
		t.Errorf("listed again after deleting everything: %+v", list)
	}
}

// A session prompted before anyone read it (galopin restarted, or dropped its transcript)
// keeps its older messages, and a rollback to a message Vibe never recorded (a command Vibe
// answers itself) is refused instead of hitting an older turn and its files.
func TestVibeEnginePromptBeforeReadingKeepsTheHistory(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "reopen"})
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(r.work, "important.txt")
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "w1", Name: "write_file", Arguments: `{"path":"` + target + `","content":"keep me\n"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "keep me", Scenario: mockllm.Scenario{Content: []string{"written"}, FinishReason: "stop"}}},
	})
	r.turn(sess.ID, "fix what /help says", backend.DecisionOnce)
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	r.turn(sess.ID, "beta", backend.DecisionOnce)

	if err := r.b.Stop(); err != nil {
		t.Logf("stop: %v", err)
	}
	r.start()
	if _, err := r.b.ListSessions(ctx, r.work); err != nil {
		t.Fatal(err)
	}
	r.turn(sess.ID, "/help", backend.DecisionOnce) // no one has read the transcript yet
	users, _, _ := transcriptIDs(t, r, sess.ID)
	if len(users) != 3 {
		t.Fatalf("user messages after the reopen = %v, want the two older ones and the new one", users)
	}
	rv := r.b.(backend.Reverter)
	if err := rv.Revert(ctx, r.work, sess.ID, users[2]); err == nil {
		t.Error("a message Vibe does not list was rolled back")
	}
	if _, err := os.Stat(target); err != nil {
		t.Errorf("the refused rollback touched an older turn's file: %v", err)
	}
	r.turn(sess.ID, "gamma", backend.DecisionOnce)
	users, _, _ = transcriptIDs(t, r, sess.ID)
	if err := rv.Revert(ctx, r.work, sess.ID, users[len(users)-1]); err != nil {
		t.Errorf("rollback of the newest turn after a reopen: %v", err)
	}
	if left, _, _ := transcriptIDs(t, r, sess.ID); len(left) != 3 {
		t.Errorf("user messages after the rollback = %v, want 3", left)
	}
	if _, err := os.Stat(target); err != nil {
		t.Errorf("rolling back the newest turn touched an older turn's file: %v", err)
	}
}

// The link to Cerea drops while a reopened session's history is still arriving. The next
// prompt repeats an older one word for word: its rollback is its own, never the older turn's.
func TestVibeEngineALoadCutShortStillRollsBackTheRightTurn(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "cut short"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	for i := range 12 {
		r.turn(sess.ID, fmt.Sprintf("turn %d", i), backend.DecisionOnce)
	}
	target := filepath.Join(r.work, "important.txt")
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "w1", Name: "write_file", Arguments: `{"path":"` + target + `","content":"keep me\n"}`}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "keep me", Scenario: mockllm.Scenario{Content: []string{"written"}, FinishReason: "stop"}}},
	})
	r.turn(sess.ID, "fix the tests", backend.DecisionOnce)
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	r.turn(sess.ID, "beta", backend.DecisionOnce)

	if err := r.b.Stop(); err != nil {
		t.Logf("stop: %v", err)
	}
	r.start()
	if _, err := r.b.ListSessions(ctx, r.work); err != nil {
		t.Fatal(err)
	}
	cut, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	if _, err := r.b.Transcript(cut, r.work, sess.ID); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the load was not cut short: %v", err)
	}
	r.turn(sess.ID, "fix the tests", backend.DecisionOnce)
	users, _, _ := transcriptIDs(t, r, sess.ID)
	if len(users) != 15 {
		t.Fatalf("%d user messages after the reopen, want the 14 older ones and the new one", len(users))
	}
	if err := r.b.(backend.Reverter).Revert(ctx, r.work, sess.ID, users[14]); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if left, _, _ := transcriptIDs(t, r, sess.ID); len(left) != 14 {
		t.Errorf("%d user messages after the rollback, want 14", len(left))
	}
	if _, err := os.Stat(target); err != nil {
		t.Errorf("the rollback touched the older turn's file: %v", err)
	}
}

// "Always allow" on a compound command is not asked again for the same line.
func TestVibeEngineAlwaysOnACompoundCommandHolds(t *testing.T) {
	r := newVibeRig(t)
	mc, ws := vibeMachine(t, r)
	s := sessionOf(t, vibeOp(t, mc, "session.create", map[string]any{"workspaceId": ws}))
	const line = "mkdir -p sub && cd sub && touch ran.txt 2>&1"
	ran := filepath.Join(r.work, "sub", "ran.txt")
	for i, id := range []string{"call_first", "call_again"} {
		r.scenario(mockllm.Scenario{ToolCalls: []mockllm.ToolCall{{ID: id, Name: "bash", Arguments: `{"command":"` + line + `"}`}},
			Content: []string{"done"}, FinishReason: "tool_calls", ChunkDelayMs: 200})
		vibeOp(t, mc, "session.prompt", map[string]any{"sessionId": s.ID, "text": "run it " + id})
		asked, busy, deadline := 0, false, time.After(2*time.Minute)
		for done := false; !done; {
			for _, req := range mc.mat.PendingPermissionRequests(s.ID) {
				if asked++; i == 0 {
					vibeOp(t, mc, "permission.reply", map[string]any{"sessionId": s.ID, "requestId": req.ID, "decision": "always"})
				} else {
					t.Fatalf("asked again: %+v (stored %+v)", req.Metadata, r.b.(backend.RuleHost).Exceptions(s.ID))
				}
			}
			st, _ := mc.mat.Status(s.ID)
			busy = busy || st == backend.StatusBusy
			done = busy && st != backend.StatusBusy
			select {
			case <-deadline:
				t.Fatal("turn timed out")
			case <-time.After(20 * time.Millisecond):
			}
		}
		if _, err := os.Stat(ran); err != nil || (i == 0 && asked != 1) {
			t.Fatalf("turn %d: asked %d times, ran: %v", i, asked, err)
		}
		_ = os.Remove(ran)
	}
}

// A file Vibe shows with galopin's show_user is on the call's part, as it happens and after
// a restart, also when the program ignores the tool's answer. (What must not raise a card is
// in acp's TestVibeShowUserCallIsPresented.)
func TestVibeEngineShowUser(t *testing.T) {
	at, tc, root := showRig(t, permrules.Ask, policy.Default())
	writeSized(t, filepath.Join(root, "luma.html"), 40)
	r := newVibeRig(t)
	ctx := context.Background()
	srv := mcpserve.New(mcpTools, func(ctx context.Context, session, tool string, args json.RawMessage) (string, error) {
		if tool != "show_user" {
			return "", errors.New("unexpected tool " + tool)
		}
		return at.showUser(ctx, tc, backend.ToolCall{Tool: tool, SessionID: session, Args: args})
	}, "test")
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() { _ = r.b.Stop(); ts.Close() })
	r.b.(backend.MCPHost).SetMCPIssuer(&mcpGate{srv: srv, base: ts.URL})

	shown := func(sessionID string) (paths []string) {
		t.Helper()
		tr, err := r.b.Transcript(ctx, r.work, sessionID)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range tr.Messages {
			for _, p := range m.Parts {
				if p.Presented != nil {
					paths = append(paths, p.Presented.Path)
				}
			}
		}
		return paths
	}
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "show"})
	if err != nil {
		t.Fatal(err)
	}
	program, _ := json.Marshal(map[string]string{"code": "async function main() {\n" +
		"  await tools.mcp_galopin.show_user({ path: 'luma.html', title: 'Luma' });\n  return 'program-done';\n}"})
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_s", Name: "run_typescript", Arguments: string(program)}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "program-done", Scenario: mockllm.Scenario{Content: []string{"program ran"}, FinishReason: "stop"}}},
	})
	asks, reply := r.turn(sess.ID, "show it", backend.DecisionOnce)
	if !strings.Contains(reply, "program ran") {
		t.Fatalf("the program did not finish: reply %q", reply)
	}
	if len(asks) != 0 {
		t.Errorf("Vibe asked %d time(s) before showing a file: it changes nothing and never asks", len(asks))
	}
	if got := shown(sess.ID); !slices.Equal(got, []string{"luma.html"}) {
		t.Errorf("shown files = %v, want luma.html", got)
	}
	if err := r.b.Stop(); err != nil {
		t.Fatal(err)
	}
	r.start()
	if got := shown(sess.ID); !slices.Equal(got, []string{"luma.html"}) {
		t.Errorf("after a restart, shown files = %v, want luma.html", got)
	}
}
