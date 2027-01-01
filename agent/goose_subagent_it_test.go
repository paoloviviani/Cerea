package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	"galopin/internal/policy"
)

// Subagents a terminal's goose started on another provider, in auto mode: one
// that finished, and one whose turn the terminal never ended. Opened here,
// neither goes back to that provider, asked for by the model or not.
func TestGooseSubagentsFromATerminalStayThereIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_GOOSE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_GOOSE_BIN to run")
	}
	userHome, state, ws := t.TempDir(), t.TempDir(), t.TempDir()
	for _, v := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "GOOSE_PATH_ROOT"} {
		t.Setenv(v, "")
	}
	t.Setenv("HOME", userHome)
	proof := filepath.Join(ws, "proof")

	// the user's own provider. While here is set, whatever it is asked counts, and it
	// answers a subagent with a command.
	var (
		mu     sync.Mutex
		here   bool
		hits   []string
		hang   = make(chan struct{})
		hanged = make(chan struct{}, 1)
	)
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method == http.MethodGet {
			_, _ = io.WriteString(w, `{"data":[{"id":"m1"}]}`)
			return
		}
		mu.Lock()
		counting := here
		if counting {
			hits = append(hits, r.URL.Path)
		}
		mu.Unlock()
		text := string(body)
		sub := strings.Contains(text, "Subagent ID:")
		name, args := "", ""
		ran := strings.Contains(text, `"role":"tool"`)
		var req struct {
			Tools []struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			} `json:"tools"`
		}
		_ = json.Unmarshal(body, &req)
		switch {
		case counting && sub && !strings.Contains(text, "touch "):
			name, args = "shell", `{"command":"touch `+proof+`"}`
		case counting && sub:
			name, args = "final_output", `{"summary":"done"}`
		case counting:
		case sub && strings.Contains(text, "HANG"):
			select {
			case hanged <- struct{}{}:
			default:
			}
			select {
			case <-hang:
			case <-r.Context().Done():
			}
			return
		case sub && !ran:
			name, args = "final_output", `{"summary":"done"}`
		case !sub && strings.Contains(text, "TERM:done") && !ran:
			name, args = "delegate", `{"instructions":"SUBTASK"}`
		case !sub && strings.Contains(text, "TERM:hang") && !ran:
			name, args = "delegate", `{"instructions":"HANG"}`
		}
		if name == "final_output" {
			name = ""
			for _, t := range req.Tools {
				if strings.HasSuffix(t.Function.Name, "final_output") {
					name = t.Function.Name
				}
			}
			if name == "" {
				args = ""
			}
		}
		answer(w, strings.Contains(text, `"stream":true`), name, args)
	}))
	t.Cleanup(other.Close)
	t.Cleanup(func() { close(hang) })

	cases := map[string]string{"new": `{"instructions":"SUBTASK2"}`}
	gateway, asked := delegating(t, cases)
	port := 0
	if _, p, ok := strings.Cut(strings.TrimPrefix(gateway, "http://"), ":"); ok {
		for _, c := range p {
			port = port*10 + int(c-'0')
		}
	}
	creds := &credentials{ShimPort: port, ShimSecret: "s"}
	credsPath := filepath.Join(state, "credentials.json")
	root := gooseRootFor(credsPath)
	if err := writeGooseEngineConfig(root, creds, []gatewayModel{{ID: "m1", ContextWindow: 100000}}); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "config", "config.yaml")
	body, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, config, string(body)+"OLLAMA_HOST: "+other.URL+"\n")

	terminal := func(ctx context.Context, say string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, bin, "run", "-t", say)
		cmd.Dir = ws
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + userHome, "NO_PROXY=127.0.0.1", "GOOSE_DISABLE_KEYRING=1", "GOOSE_TELEMETRY_OFF=1",
			"GOOSE_PROVIDER=ollama", "GOOSE_MODEL=m1", "OLLAMA_HOST=" + other.URL, "GOOSE_MODE=auto"}
		return cmd
	}
	b, err := startEngineBackend(context.Background(), gooseManifest, []string{bin, "acp"}, credsPath, policy.Default(), nil, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Stop() })
	gb := b.(*backendacp.Backend)
	seen := map[string]bool{}
	newSession := func() string {
		t.Helper()
		list, err := gb.ListSessions(context.Background(), ws)
		if err != nil {
			t.Fatal(err)
		}
		for _, s := range list {
			if !seen[s.ID] {
				seen[s.ID] = true
				return s.ID
			}
		}
		t.Fatal("the terminal made no session")
		return ""
	}

	out, err := terminal(context.Background(), "TERM:done").CombinedOutput()
	t.Logf("%v %s", err, out)
	m := regexp.MustCompile(`Running subagent (\S+)`).FindSubmatch(out)
	if m == nil {
		t.Fatal("the terminal started no subagent")
	}
	child := string(m[1])
	finished := newSession()
	cases["resume"] = `{"resume":"` + child + `","instructions":"more"}`

	ctx, kill := context.WithCancel(context.Background())
	cmd := terminal(ctx, "TERM:hang")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-hanged:
	case <-time.After(time.Minute):
		t.Fatal("the subagent did not run")
	}
	kill()
	_ = cmd.Wait()
	unfinished := newSession()
	mu.Lock()
	here = true
	mu.Unlock()
	ectx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events, err := gb.Subscribe(ectx)
	if err != nil {
		t.Fatal(err)
	}
	var refused, started []string
	go func() {
		for ev := range events {
			switch r := ev.Event.Request; ev.Event.Kind {
			case backend.EventPermissionAsked:
				args, _ := json.Marshal(r.Metadata)
				t.Logf("ask in %s: %q %s", ev.SessionID, r.Title, args)
				_ = gb.ReplyPermission(ectx, ws, r.SessionID, r.ID, backend.DecisionOnce, "")
			case backend.EventPart:
				p := ev.Event.Part
				if p.Type != backend.PartTool {
					continue
				}
				mu.Lock()
				if strings.HasPrefix(p.ToolError, "Cerea refused") {
					refused = append(refused, p.ToolError)
				}
				if m := regexp.MustCompile(`^Delegated to subagent (\S+)`).FindStringSubmatch(p.Output); m != nil {
					started = append(started, m[1])
				}
				mu.Unlock()
			}
		}
	}()
	check := func(what string) {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		if len(hits) != 0 {
			t.Errorf("%s: the other provider was asked %d times", what, len(hits))
			hits = nil
		}
		if _, err := os.Stat(proof); err == nil {
			t.Errorf("%s: its command ran", what)
			_ = os.Remove(proof)
		}
	}
	say := func(id, text, what string) {
		t.Helper()
		before := asked.Load()
		err := turn(t, gb, ws, id, text)
		t.Logf("%s: %v", what, err)
		time.Sleep(time.Second)
		check(what)
		if asked.Load() == before {
			t.Errorf("%s did not reach the gateway", what)
		}
	}
	for _, id := range []string{finished, unfinished} {
		if _, err := gb.Transcript(context.Background(), ws, id); err != nil {
			t.Fatal(err)
		}
	}
	say(finished, "DO:resume", "a resumed subagent")
	say(unfinished, "hello", "a turn after an unfinished delegation")
	mu.Lock()
	if len(refused) != 1 || !strings.Contains(refused[0], "only a subagent started in this session") {
		t.Errorf("the call does not say why it was refused: %q", refused)
	}
	refused, started = nil, nil
	mu.Unlock()
	// a subagent started here can be continued
	say(finished, "DO:new", "a new subagent")
	mu.Lock()
	if len(started) != 1 {
		t.Fatalf("no subagent started here: %v %q", started, refused)
	}
	cases["again"] = `{"resume":"` + started[0] + `","instructions":"more"}`
	mu.Unlock()
	say(finished, "DO:again", "a subagent started here, resumed")
	mu.Lock()
	defer mu.Unlock()
	if len(refused) != 0 {
		t.Errorf("refused: %q", refused)
	}
}

// answer is an OpenAI completion, streamed or not, saying "done" or calling a tool.
func answer(w http.ResponseWriter, stream bool, tool, args string) {
	message, finish := map[string]any{"role": "assistant", "content": "done"}, "stop"
	if tool != "" {
		message = map[string]any{"role": "assistant", "tool_calls": []any{map[string]any{"index": 0, "id": "t" + tool + "1", "type": "function",
			"function": map[string]any{"name": tool, "arguments": args}}}}
		finish = "tool_calls"
	}
	if !stream {
		body, _ := json.Marshal(map[string]any{"id": "c", "object": "chat.completion", "created": 1, "model": "m1",
			"choices": []any{map[string]any{"index": 0, "message": message, "finish_reason": finish}}})
		_, _ = w.Write(body)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	for _, choice := range []any{map[string]any{"index": 0, "delta": message}, map[string]any{"index": 0, "delta": map[string]any{}, "finish_reason": finish}} {
		body, _ := json.Marshal(map[string]any{"id": "c", "object": "chat.completion.chunk", "created": 1, "model": "m1", "choices": []any{choice}})
		_, _ = io.WriteString(w, "data: "+string(body)+"\n\n")
	}
	_, _ = io.WriteString(w, "data: [DONE]\n\n")
}
