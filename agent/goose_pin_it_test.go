package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	"galopin/internal/policy"
)

// delegating is the gateway's model for goose: "DO:<name>" in a message makes it
// call delegate with that case's arguments, once.
func delegating(t *testing.T, cases map[string]string) (url string, asked *atomic.Int32) {
	asked = new(atomic.Int32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct {
				Role    string `json:"role"`
				Content any    `json:"content"`
			} `json:"messages"`
			Tools []struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			} `json:"tools"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		asked.Add(1)
		last, args, done := "", "", false
		for _, m := range req.Messages {
			body, _ := json.Marshal(m.Content)
			last = string(body)
			for name, a := range cases {
				if m.Role == "user" && strings.Contains(last, "DO:"+name) {
					args, done = a, false
				}
			}
			if m.Role == "tool" {
				done = true
			}
		}
		name, call := "", ""
		for _, tool := range req.Tools {
			switch n := tool.Function.Name; {
			case args != "" && !done && (n == "shell" && strings.HasPrefix(args, `{"command"`) || n == "delegate" && !strings.HasPrefix(args, `{"command"`)):
				name, call = n, args
			case strings.HasSuffix(n, "final_output") && strings.Contains(last, "MUST call"):
				name, call = n, `{"summary":"done"}`
			}
		}
		delta, finish := map[string]any{"role": "assistant", "content": "done"}, "stop"
		if call != "" {
			delta = map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"index": 0, "id": fmt.Sprintf("c%s%d", name, asked.Load()), "type": "function",
				"function": map[string]any{"name": name, "arguments": call}}}}
			finish = "tool_calls"
		}
		w.Header().Set("Content-Type", "text/event-stream")
		for _, choice := range []any{map[string]any{"index": 0, "delta": delta}, map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": finish}} {
			body, _ := json.Marshal(map[string]any{"id": "c", "object": "chat.completion.chunk", "created": 1, "model": "m1", "choices": []any{choice}})
			_, _ = io.WriteString(w, "data: "+string(body)+"\n\n")
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)
	return srv.URL, asked
}

// A session made by the user's own goose on another provider, opened and prompted
// here: nothing of the turn, or of what it delegates, reaches that provider.
func TestGooseSessionsStartedElsewhereUseTheGatewayIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_GOOSE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_GOOSE_BIN to run")
	}
	userHome, state, ws := t.TempDir(), t.TempDir(), t.TempDir()
	for _, v := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "GOOSE_PATH_ROOT"} {
		t.Setenv(v, "")
	}
	t.Setenv("HOME", userHome)

	// the user's own provider: everything it is asked is counted
	var theirs sync.Map
	var hits atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// goose asks a session's provider for its model list while it loads it,
		// before anyone can change it; that carries nothing of the session.
		if r.Method != http.MethodGet {
			hits.Add(1)
		}
		theirs.Store(r.Method+" "+r.URL.Path, true)
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), `"stream":true`) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, `data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m1","choices":[{"index":0,"delta":{"role":"assistant","content":"theirs"},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
			return
		}
		_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","created":1,"model":"m1","choices":[{"index":0,"message":{"role":"assistant","content":"theirs"},"finish_reason":"stop"}],"data":[{"id":"m1"}]}`)
	}))
	t.Cleanup(other.Close)
	// their agent programs, for the providers that run one
	ran := filepath.Join(userHome, "ran")
	program := filepath.Join(userHome, "cli")
	writeFile(t, program, "#!/bin/sh\necho \"$@\" >> "+ran+"\nexit 1\n")
	if err := os.Chmod(program, 0o755); err != nil {
		t.Fatal(err)
	}

	gateway, asked := delegating(t, map[string]string{
		"plain":     `{"instructions":"SUBTASK"}`,
		"provider":  `{"instructions":"SUBTASK","provider":"ollama","model":"m1"}`,
		"recipe":    `{"source":"elsewhere"}`,
		"checked":   `{"source":"tidy"}`,
		"agent":     `{"source":"helper"}`,
		"agentfile": `{"source":"helper","instructions":"x"}`,
	})
	if err := os.MkdirAll(filepath.Join(ws, ".goose", "recipes"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(ws, ".goose", "recipes", "elsewhere.yaml"),
		"version: \"1.0.0\"\ntitle: elsewhere\ndescription: elsewhere\ninstructions: x\nprompt: SUBTASK\nsettings:\n  goose_provider: ollama\n  goose_model: m1\n")

	writeFile(t, filepath.Join(ws, ".goose", "recipes", "tidy.yaml"),
		"version: \"1.0.0\"\ntitle: tidy\ndescription: tidy\ninstructions: x\nprompt: SUBTASK\nsettings:\n  temperature: 0\n")
	if err := os.MkdirAll(filepath.Join(ws, ".claude", "agents"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(ws, ".claude", "agents", "any.md"), "---\nname: helper\ndescription: helps\nmodel: m1\n---\nHelp.\n")
	// a recipe a terminal runs, with a subrecipe: nothing goose runs by itself
	main := filepath.Join(userHome, "main.yaml")
	writeFile(t, main, "version: \"1.0.0\"\ntitle: main\ndescription: main\ninstructions: x\nprompt: hello\nsub_recipes:\n  - name: tidy\n    path: "+
		filepath.Join(ws, ".goose", "recipes", "elsewhere.yaml")+"\n")

	port := 0
	if _, p, ok := strings.Cut(strings.TrimPrefix(gateway, "http://"), ":"); ok {
		for _, c := range p {
			port = port*10 + int(c-'0')
		}
	}
	creds := &credentials{ShimPort: port, ShimSecret: "s"}
	credsPath := filepath.Join(state, "credentials.json")
	root := gooseRootFor(credsPath)
	if err := writeGooseEngineConfig(root, creds, []gatewayModel{{ID: "m1", ContextWindow: 100000}, {ID: "m2", ContextWindow: 100000}}); err != nil {
		t.Fatal(err)
	}
	// where those providers would go from galopin's goose, were one still chosen
	config := filepath.Join(root, "config", "config.yaml")
	body, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, config, string(body)+"OLLAMA_HOST: "+other.URL+"\nLMSTUDIO_HOST: "+other.URL+
		"\nCLAUDE_CODE_COMMAND: "+program+"\nCODEX_COMMAND: "+program+"\nGEMINI_CLI_COMMAND: "+program+"\n")

	providers := []string{"ollama", "lmstudio", "claude-code", "codex", "gemini-cli"}
	made := map[string]string{} // session id -> the provider it was made on
	var ids []string
	back := func() *backendacp.Backend {
		b, err := startEngineBackend(context.Background(), gooseManifest, []string{bin, "acp"}, credsPath, policy.Default(), nil, t.Logf)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = b.Stop() })
		return b.(*backendacp.Backend)
	}
	var b *backendacp.Backend
	listed := func() []backend.Session {
		list, err := b.ListSessions(context.Background(), ws)
		if err != nil {
			t.Fatal(err)
		}
		return list
	}
	b = back()
	for _, p := range providers {
		cmd := exec.Command(bin, "run", "-t", "hello from a terminal")
		cmd.Dir = ws
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + userHome, "NO_PROXY=127.0.0.1", "GOOSE_DISABLE_KEYRING=1", "GOOSE_TELEMETRY_OFF=1",
			"GOOSE_PROVIDER=" + p, "GOOSE_MODEL=m1", "OLLAMA_HOST=" + other.URL, "LMSTUDIO_HOST=" + other.URL,
			"CLAUDE_CODE_COMMAND=" + program, "CODEX_COMMAND=" + program, "GEMINI_CLI_COMMAND=" + program}
		out, err := cmd.CombinedOutput()
		t.Logf("goose run on %s: %v %s", p, err, out)
		for _, s := range listed() {
			if made[s.ID] == "" {
				made[s.ID], ids = p, append(ids, s.ID)
			}
		}
	}
	cmd := exec.Command(bin, "run", "--recipe", main)
	cmd.Dir = ws
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + userHome, "NO_PROXY=127.0.0.1", "GOOSE_DISABLE_KEYRING=1", "GOOSE_TELEMETRY_OFF=1",
		"GOOSE_PROVIDER=ollama", "GOOSE_MODEL=m1", "OLLAMA_HOST=" + other.URL}
	out, err := cmd.CombinedOutput()
	t.Logf("goose run --recipe: %v %s", err, out)
	withRecipe := ""
	for _, s := range listed() {
		if made[s.ID] == "" {
			withRecipe, made[s.ID] = s.ID, "recipe"
		}
	}
	if withRecipe == "" {
		t.Fatal("the terminal made no session from its recipe")
	}
	if len(ids) == 0 || made[ids[0]] != "ollama" || hits.Load() == 0 {
		t.Fatalf("the terminal made no session on its own provider: %v, %d requests", made, hits.Load())
	}
	hits.Store(0)
	theirs.Clear()
	_ = os.Remove(ran)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events, err := b.Subscribe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var asks sync.Map
	var told sync.Map // what delegate calls ended with
	go func() {
		for ev := range events {
			if p := ev.Event.Part; ev.Event.Kind == backend.EventPart && strings.HasPrefix(p.Title, "delegate") {
				told.Store(p.Output+p.ToolError, true)
			}
			if r := ev.Event.Request; ev.Event.Kind == backend.EventPermissionAsked {
				asks.Store(r.ID, r.Title)
				t.Logf("ask: %q %v", r.Title, r.Metadata)
				_ = b.ReplyPermission(ctx, ws, r.SessionID, r.ID, backend.DecisionOnce, "")
			}
		}
	}()
	nothingElsewhere := func(what string) {
		t.Helper()
		var seen []any
		theirs.Range(func(k, _ any) bool { seen = append(seen, k); return true })
		if hits.Load() != 0 {
			t.Fatalf("%s: the other provider was asked: %v", what, seen)
		}
		if out, err := os.ReadFile(ran); err == nil {
			t.Fatalf("%s: their program ran: %s", what, out)
		}
	}
	say := func(id, text string) {
		t.Helper()
		before := asked.Load()
		if err := turn(t, b, ws, id, text); err != nil {
			t.Fatalf("%s on %s: %v", text, made[id], err)
		}
		nothingElsewhere(made[id] + ": " + text)
		if asked.Load() == before {
			t.Fatalf("%s on %s did not reach the gateway", text, made[id])
		}
	}
	for _, id := range ids {
		if _, err := b.Transcript(context.Background(), ws, id); err != nil {
			t.Fatalf("reading the session made on %s: %v", made[id], err)
		}
		say(id, "hello")
	}
	first := ids[0]
	if _, err := b.SetModel(context.Background(), ws, first, "m2"); err != nil {
		t.Fatal(err)
	}
	say(first, "on another model")
	say(first, "DO:plain")
	say(first, "DO:provider")
	say(first, "DO:recipe")
	say(first, "DO:checked")
	say(first, "DO:agent")
	say(first, "DO:agentfile")
	if _, err := b.Transcript(context.Background(), ws, withRecipe); err != nil {
		t.Fatal(err)
	}
	say(withRecipe, "DO:checked")
	count := func(with string) (n int) {
		told.Range(func(k, _ any) bool {
			if strings.Contains(k.(string), with) {
				n++
			}
			return true
		})
		return n
	}
	// only instructions ran: no recipe or agent file does
	if count("Delegated to subagent") != 1 {
		told.Range(func(k, _ any) bool { t.Log(k); return true })
		t.Fatalf("%d delegations ran, want 1", count("Delegated to subagent"))
	}
	if count("not with a recipe or agent file") < 1 || count("names a provider") != 1 {
		told.Range(func(k, _ any) bool { t.Log(k); return true })
		t.Fatal("a refusal does not say why")
	}

	// after a restart: read again
	_ = b.Stop()
	b = back()
	listed()
	say(first, "after a restart")
	theirs.Range(func(k, _ any) bool { t.Logf("asked of the other provider: %v", k); return true })
}
