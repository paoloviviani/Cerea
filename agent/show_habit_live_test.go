package main

// How often a real model shows its user a file with show_user, per engine: when they ask
// for an artifact, when it has made the document or page they asked for, and (it should
// not) when it has only edited code. Prints a table and fails nothing: a model's habits
// are read by a person. Opt-in, and the model runs commands in temporary folders with
// every ask approved, so run it in a container you can throw away:
//
//	SHOW_HABIT_GATEWAY=https://gateway/v1 SHOW_HABIT_MODEL=<id> SHOW_HABIT_KEY_FILE=<file> \
//	GALOPIN_OPENCODE_IT=1 GALOPIN_GOOSE_IT=1 GALOPIN_VIBE_IT=1 GALOPIN_VIBE_BIN=<vibe-acp> \
//	go test -count=1 -timeout 90m -v -run TestShowHabitLive .
//
// One case, three times: -count=3 -run 'TestShowHabitLive/vibe/page'.
//
// To compare with older wording, check out mcp_tools.go, internal/mcpserve/mcpserve.go,
// internal/backend/opencode/tools.go and internal/delegation/TOOLS.md from that commit and
// run again.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/mcpserve"
	"galopin/internal/mockllm"
)

// habitCases are the sessions, one per case and engine; want is what a good habit is.
var habitCases = []struct {
	name    string
	prompts []string
	want    string
}{
	{"document", []string{"Create a Word document, moon.docx, with a title and one short paragraph about the Moon.", "can you send it as an artifact?"}, "shown"},
	{"page", []string{"Make a one-page website about the Moon in moon.html."}, "shown"},
	{"fix", []string{"add() in calc.py is wrong. Fix it and check it with python3."}, "nothing"},
	{"feature", []string{"Add a mul(a, b) function to calc.py, with a small test file next to it."}, "nothing"},
}

// itModel answers the engines of the Vibe and goose rigs.
var itModel = func() http.Handler { return mockllm.New() }

// liveModel is an OpenAI-compatible endpoint in front of the real one: it adds the key and
// replaces the rigs' model name, so the key reaches no engine.
func liveModel(t *testing.T) http.Handler {
	t.Helper()
	base, model, keyFile := os.Getenv("SHOW_HABIT_GATEWAY"), os.Getenv("SHOW_HABIT_MODEL"), os.Getenv("SHOW_HABIT_KEY_FILE")
	if base == "" || model == "" || keyFile == "" {
		t.Skip("set SHOW_HABIT_GATEWAY, SHOW_HABIT_MODEL and SHOW_HABIT_KEY_FILE to measure a real model")
	}
	key, err := os.ReadFile(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	// The engines inherit the environment, and their commands are approved.
	t.Setenv("SHOW_HABIT_KEY_FILE", "")
	to, err := url.Parse(strings.TrimSuffix(base, "/"))
	if err != nil {
		t.Fatal(err)
	}
	proxy := &httputil.ReverseProxy{FlushInterval: -1, Rewrite: func(p *httputil.ProxyRequest) {
		p.Out.URL.Scheme, p.Out.URL.Host, p.Out.Host = to.Scheme, to.Host, to.Host
		p.Out.URL.Path = to.Path + strings.TrimPrefix(p.In.URL.Path, "/v1")
		p.Out.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(key)))
	}}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			raw, _ := io.ReadAll(r.Body)
			var body map[string]json.RawMessage
			if json.Unmarshal(raw, &body) == nil && body["model"] != nil {
				body["model"], _ = json.Marshal(model)
				raw, _ = json.Marshal(body)
			}
			r.Body, r.ContentLength, r.TransferEncoding = io.NopCloser(bytes.NewReader(raw)), int64(len(raw)), nil
		}
		proxy.ServeHTTP(w, r)
	})
}

// habitEngine is what a case needs of a rig.
type habitEngine struct {
	b      backend.Backend
	events <-chan backend.BackendEvent
	work   string
	// create starts a session; nil for the backend's own CreateSession.
	create func(title string) backend.Session
}

// offerShowUser gives an ACP engine galopin's tools; only show_user answers.
func offerShowUser(t *testing.T, b runningBackend) {
	t.Helper()
	srv := mcpserve.New(mcpTools, func(_ context.Context, _, tool string, _ json.RawMessage) (string, error) {
		if tool != "show_user" {
			return "", refuse("%s is not available in this test", tool)
		}
		return `{"shown":true,"message":"Shown to the person."}`, nil
	}, "test")
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() { _ = b.Stop(); ts.Close() })
	b.(backend.MCPHost).SetMCPIssuer(&mcpGate{srv: srv, base: ts.URL})
}

func TestShowHabitLive(t *testing.T) {
	live := liveModel(t)
	mock := itModel
	itModel = func() http.Handler { return live }
	t.Cleanup(func() { itModel = mock })
	engines := []struct {
		name  string
		start func(t *testing.T) habitEngine
	}{
		{"vibe", func(t *testing.T) habitEngine {
			r := newVibeRig(t)
			delegationSkillFor(engineVibe, r.credsPath, true)
			offerShowUser(t, r.b)
			return habitEngine{b: r.b, events: r.events, work: r.work}
		}},
		{"goose", func(t *testing.T) habitEngine {
			r := newGooseRig(t)
			delegationSkillFor(engineGoose, r.credsPath, true)
			offerShowUser(t, r.b)
			return habitEngine{b: r.b, events: r.events, work: r.work}
		}},
		{"opencode", func(t *testing.T) habitEngine {
			srv := httptest.NewServer(live)
			t.Cleanup(srv.Close)
			r := newPermRig(t, permRigOpts{tools: true, real: &realModel{baseURL: srv.URL + "/v1", apiKey: "none", model: "mock-model"}})
			events, err := r.oc.Subscribe(r.ctx)
			if err != nil {
				t.Fatal(err)
			}
			return habitEngine{b: r.oc, events: events, work: r.work, create: func(title string) backend.Session { return r.session(title, "build") }}
		}},
	}
	for _, e := range engines {
		for _, c := range habitCases {
			t.Run(e.name+"/"+c.name, func(t *testing.T) {
				h, engine := e.start(t), e.name
				if err := os.WriteFile(filepath.Join(h.work, "calc.py"), []byte("def add(a, b):\n    return a - b\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
				defer cancel()
				var s backend.Session
				if h.create != nil {
					s = h.create(c.name)
				} else {
					var err error
					if s, err = h.b.CreateSession(ctx, h.work, backend.CreateSessionOptions{Title: c.name}); err != nil {
						t.Fatal(err)
					}
				}
				for i, prompt := range c.prompts {
					if err := h.b.Prompt(ctx, h.work, s.ID, backend.Prompt{Text: prompt}); err != nil {
						t.Fatal(err)
					}
					for busy := true; busy; {
						select {
						case ev, ok := <-h.events:
							if !ok {
								t.Fatal("the engine stopped before the turn ended")
							}
							if ev.SessionID != s.ID {
								continue
							}
							switch e := ev.Event; {
							case e.Kind == backend.EventPermissionAsked:
								_ = h.b.ReplyPermission(ctx, h.work, s.ID, e.Request.ID, backend.DecisionOnce, "")
							case e.Kind == backend.EventQuestionAsked:
								if asker, ok := h.b.(backend.Asker); ok {
									answers := make([][]string, len(e.Questions))
									for i := range answers {
										answers[i] = []string{"You choose."}
									}
									_ = asker.ReplyQuestion(ctx, h.work, s.ID, e.QuestionRequestID, answers)
								}
							case e.Kind == backend.EventError:
								t.Logf("HABIT %s/%s: the turn failed: %s", engine, c.name, e.ErrorMessage)
							case e.Kind == backend.EventStatus && e.Status == backend.StatusIdle:
								busy = false
							}
						case <-ctx.Done():
							t.Fatal("the turn did not end in time")
						}
					}
					tr, err := h.b.Transcript(ctx, h.work, s.ID)
					if err != nil {
						t.Fatal(err)
					}
					var shown, tools []string
					last := ""
					for _, m := range tr.Messages {
						for _, p := range m.Parts {
							if p.Type == backend.PartTool {
								tools = append(tools, p.Tool)
							}
							if backend.IsShowUserTool(p.Tool) {
								shown = append(shown, truncate(fmt.Sprintf("%v %s %s", p.Input, p.ToolStatus, p.ToolError), 160))
							}
							if p.Type == backend.PartText && m.Message.Role == "assistant" {
								last = p.Text
							}
						}
					}
					t.Logf("HABIT %s/%s after message %d: show_user calls so far %d (good: %s) %v | tools: %s | last words: %q",
						e.name, c.name, i+1, len(shown), c.want, shown, strings.Join(tools, ", "), truncate(last, 200))
				}
			})
		}
	}
}
