// Package mockllm is a minimal OpenAI-compatible upstream for the agent's
// integration tests: GET /v1/models and streaming POST /v1/chat/completions,
// scripted through the same /__control plane as the chat app's mock
// (POST /__control/scenario {"scenario": {...}}).
//
// It lives here, in Go and in-process, so the real-opencode tests need no
// Node and no second repository: they run the same on a laptop, on this box
// and in a scheduled CI job against opencode's latest release.
package mockllm

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ToolCall is one call the upstream asks the client to make.
type ToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// Scenario scripts every following completion until the next one is set.
// Routes lets one scenario serve a whole subagent tree: when the request's
// messages contain Contains, that route's Scenario answers instead of the
// top level (e.g. the parent's prompt gets a task tool call, while the
// child's own prompt — which echoes the task text — gets a bash call).
// Status, when set, answers the completion with that raw HTTP status and
// Body instead of a completion — how a real provider refuses a request
// (401 on an empty account, 429 on a rate limit), which is what the
// provider-error tests drive opencode against. DelayMs holds the answer back,
// for what a test must do between a prompt and the model's reply.
type Scenario struct {
	Content      []string   `json:"content"`
	ChunkDelayMs int        `json:"chunkDelayMs"`
	ToolCalls    []ToolCall `json:"toolCalls"`
	FinishReason string     `json:"finishReason"`
	Routes       []Route    `json:"routes"`
	Status       int        `json:"status"`
	Body         string     `json:"body"`
	DelayMs      int        `json:"delayMs"`
}

// Route is one content-based override inside a Scenario.
type Route struct {
	Contains string   `json:"contains"`
	Scenario Scenario `json:"scenario"`
}

var defaultScenario = Scenario{Content: []string{"Hello", " from", " the", " mock", " server", "."}, ChunkDelayMs: 10, FinishReason: "stop"}

// namedScenarios mirrors the chat app's SCENARIOS names the tests use.
var namedScenarios = map[string]Scenario{"plainText": defaultScenario}

// Server is an http.Handler; its zero value is not usable, use New.
type Server struct {
	mu       sync.Mutex
	scenario Scenario
	// requests records every chat-completion request's prompt texts, most
	// recent last, for the integration tests to assert on: "the command's
	// expanded text reached the mock" is exactly the fact only the mock can
	// see. Capped so a long IT run cannot grow it without bound.
	requests [][]string
	// requestTools is, per entry of requests, the tool names that request
	// offered the model ([] for none): whether a request carried tools at all
	// is a fact only the mock can see (a subagent whose every tool is hidden still
	// reaches the provider, just with no tools on it).
	requestTools [][]string
	// requestModels is, per entry of requests, the model id the request ran
	// on: which model a turn used is a fact only the mock can see (a
	// background notification that bypassed the session's model shows up
	// here).
	requestModels []string
	// requestHeaders is, per entry of requests, the request's headers (one value each, names
	// lower-cased): which headers a client sends (a session id, say) is a fact only the mock sees.
	requestHeaders []map[string]string
	// tools is the tool descriptions (name -> description) of the most recent
	// chat-completion request: what the model was told it can call, which only
	// the mock can see (the task tool's list of agent types is in its description).
	tools map[string]string
}

// MockUsage is the usage every completion reports (a streamed one only when the
// client sent stream_options.include_usage, as OpenAI-compatible upstreams do).
var MockUsage = map[string]any{
	"prompt_tokens": 120, "completion_tokens": 7, "total_tokens": 127,
	"prompt_tokens_details": map[string]any{"cached_tokens": 40},
}

func New() *Server { return &Server{scenario: defaultScenario} }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/__control/requests":
		s.mu.Lock()
		out := s.requests
		s.mu.Unlock()
		if out == nil {
			out = [][]string{}
		}
		writeJSON(w, map[string]any{"requests": out})
	case r.URL.Path == "/__control/request-log":
		s.mu.Lock()
		type entry struct {
			Prompts []string `json:"prompts"`
			Tools   []string `json:"tools"`
			Model   string   `json:"model"`
		}
		out := make([]entry, len(s.requests))
		for i := range s.requests {
			out[i] = entry{Prompts: s.requests[i], Tools: []string{}}
			if i < len(s.requestTools) && s.requestTools[i] != nil {
				out[i].Tools = s.requestTools[i]
			}
			if i < len(s.requestModels) {
				out[i].Model = s.requestModels[i]
			}
		}
		s.mu.Unlock()
		writeJSON(w, map[string]any{"requests": out})
	case r.URL.Path == "/__control/request-headers":
		s.mu.Lock()
		type entry struct {
			Model   string            `json:"model"`
			Prompts []string          `json:"prompts"`
			Headers map[string]string `json:"headers"`
		}
		out := make([]entry, len(s.requests))
		for i := range s.requests {
			out[i] = entry{Prompts: s.requests[i]}
			if i < len(s.requestModels) {
				out[i].Model = s.requestModels[i]
			}
			if i < len(s.requestHeaders) {
				out[i].Headers = s.requestHeaders[i]
			}
		}
		s.mu.Unlock()
		writeJSON(w, map[string]any{"requests": out})
	case r.URL.Path == "/__control/tools":
		s.mu.Lock()
		out := s.tools
		s.mu.Unlock()
		if out == nil {
			out = map[string]string{}
		}
		writeJSON(w, map[string]any{"tools": out})
	case r.URL.Path == "/__control/reset-requests" && r.Method == http.MethodPost:
		s.mu.Lock()
		s.requests = nil
		s.requestTools = nil
		s.requestModels = nil
		s.requestHeaders = nil
		s.mu.Unlock()
		writeJSON(w, map[string]bool{"ok": true})
	case r.URL.Path == "/__control/health":
		writeJSON(w, map[string]bool{"ok": true})
	case r.URL.Path == "/__control/scenario" && r.Method == http.MethodPost:
		var body struct {
			Scenario json.RawMessage `json:"scenario"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		// A scenario is either an inline script or a name, as in the chat app's mock.
		var sc Scenario
		var name string
		if json.Unmarshal(body.Scenario, &name) == nil {
			named, ok := namedScenarios[name]
			if !ok {
				http.Error(w, "unknown scenario "+name, http.StatusBadRequest)
				return
			}
			sc = named
		} else if err := json.Unmarshal(body.Scenario, &sc); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		s.mu.Lock()
		s.scenario = sc
		s.mu.Unlock()
		writeJSON(w, map[string]bool{"ok": true})
	case r.URL.Path == "/v1/models":
		writeJSON(w, map[string]any{"object": "list", "data": []map[string]any{{"id": "mock-model", "object": "model"}}})
	case r.URL.Path == "/v1/chat/completions" && r.Method == http.MethodPost:
		s.complete(w, r)
	default:
		http.NotFound(w, r)
	}
}

func (s *Server) complete(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Model         string `json:"model"`
		Stream        bool   `json:"stream"`
		StreamOptions struct {
			IncludeUsage bool `json:"include_usage"`
		} `json:"stream_options"`
		// ReasoningEffort is recorded with the headers as "x-body-reasoning-effort": what an
		// engine's thinking setting sent is a fact only the mock sees.
		ReasoningEffort string           `json:"reasoning_effort"`
		Messages        []map[string]any `json:"messages"`
		Tools           []struct {
			Function struct {
				Name        string `json:"name"`
				Description string `json:"description"`
			} `json:"function"`
		} `json:"tools"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	sc := s.scenario
	s.mu.Unlock()
	// Content-based routing first: a subagent's own prompt echoes the task
	// text that spawned it, which is what distinguishes its requests from
	// its parent's when both hit the same mock.
	if routed, ok := sc.route(req.Messages); ok {
		sc = routed
	}
	// Once a tool result is in the history the call has happened: answer with
	// text, or the client loops forever.
	// Only results after the latest user message count: an earlier turn's
	// tool call must not stop a later prompt from making its own.
	// opencode's provider SDK carries a tool's image (a `read` of a PNG) back
	// to the model as a synthetic `user` message right after the tool
	// message. That is not a prompt: counting it as the latest one would hide
	// the tool result, and the client would loop forever. A real prompt can
	// also follow a tool message (a turn that ended on a rejected ask), so
	// only the synthetic message's own marker text is skipped.
	lastUser := -1
	for i, m := range req.Messages {
		// opencode 1.x marks that message with text; opencode 2 sends the image alone.
		if m["role"] == "user" && !(i > 0 && req.Messages[i-1]["role"] == "tool" &&
			(strings.HasPrefix(contentText(m["content"]), "Attached media from tool result:") || contentText(m["content"]) == "")) {
			lastUser = i
		}
	}
	toolResultSeen := false
	for i, m := range req.Messages {
		if m["role"] == "tool" && i > lastUser {
			toolResultSeen = true
		}
	}
	var prompts []string
	for _, m := range req.Messages {
		if m["role"] == "user" || m["role"] == "system" {
			if text := contentText(m["content"]); text != "" {
				prompts = append(prompts, text)
			}
		}
	}
	s.mu.Lock()
	s.requests = append(s.requests, prompts)
	s.requestModels = append(s.requestModels, req.Model)
	hdr := map[string]string{}
	for k, v := range r.Header {
		if len(v) > 0 {
			hdr[strings.ToLower(k)] = v[0]
		}
	}
	// the newest tool result in the request, as "x-body-last-tool-result": what a tool
	// answered an engine is a fact only the mock sees.
	for i := len(req.Messages) - 1; i >= 0; i-- {
		if req.Messages[i]["role"] == "tool" {
			if t := contentText(req.Messages[i]["content"]); t != "" {
				if len(t) > 4000 {
					t = t[:4000]
				}
				hdr["x-body-last-tool-result"] = t
			}
			break
		}
	}
	if req.ReasoningEffort != "" {
		hdr["x-body-reasoning-effort"] = req.ReasoningEffort
	}
	s.requestHeaders = append(s.requestHeaders, hdr)
	names := []string{}
	for _, t := range req.Tools {
		names = append(names, t.Function.Name)
	}
	s.requestTools = append(s.requestTools, names)
	if len(req.Tools) > 0 {
		s.tools = map[string]string{}
		for _, t := range req.Tools {
			s.tools[t.Function.Name] = t.Function.Description
		}
	}
	s.mu.Unlock()

	select {
	case <-r.Context().Done():
		return
	case <-time.After(time.Duration(sc.DelayMs) * time.Millisecond):
	}

	// A scripted upstream failure: answer with the raw status and body, the
	// way a real provider refuses a request, so the client sees the failure
	// itself rather than a scripted completion.
	if sc.Status != 0 {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(sc.Status)
		fmt.Fprint(w, sc.Body)
		return
	}

	calls := sc.ToolCalls
	if toolResultSeen {
		calls = nil
	}
	finish := sc.FinishReason
	if len(calls) > 0 {
		finish = "tool_calls"
	} else if finish == "" {
		finish = "stop"
	}

	if !req.Stream {
		msg := map[string]any{"role": "assistant", "content": join(sc.Content)}
		if len(calls) > 0 {
			msg["tool_calls"] = wireCalls(calls)
		}
		writeJSON(w, map[string]any{"id": "chatcmpl-mock", "object": "chat.completion", "model": req.Model,
			"choices": []map[string]any{{"index": 0, "message": msg, "finish_reason": finish}}, "usage": MockUsage})
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	flusher, _ := w.(http.Flusher)
	send := func(delta map[string]any, finishReason any) {
		chunk := map[string]any{"id": "chatcmpl-mock", "object": "chat.completion.chunk", "created": 0, "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": finishReason}}}
		body, _ := json.Marshal(chunk)
		fmt.Fprintf(w, "data: %s\n\n", body)
		if flusher != nil {
			flusher.Flush()
		}
	}
	send(map[string]any{"role": "assistant"}, nil)
	if len(calls) > 0 {
		send(map[string]any{"tool_calls": wireCalls(calls)}, nil)
	} else {
		for _, token := range sc.Content {
			select {
			case <-r.Context().Done():
				return // the client cancelled (a Stop): end the stream like a real upstream
			case <-time.After(time.Duration(sc.ChunkDelayMs) * time.Millisecond):
			}
			send(map[string]any{"content": token}, nil)
		}
	}
	send(map[string]any{}, finish)
	if req.StreamOptions.IncludeUsage {
		body, _ := json.Marshal(map[string]any{"id": "chatcmpl-mock", "object": "chat.completion.chunk", "created": 0,
			"model": req.Model, "choices": []map[string]any{}, "usage": MockUsage})
		fmt.Fprintf(w, "data: %s\n\n", body)
	}
	fmt.Fprint(w, "data: [DONE]\n\n")
	if flusher != nil {
		flusher.Flush()
	}
}

// route returns the first route whose Contains marker appears anywhere in
// the request's messages (matched against their JSON, so text, tool names
// and tool arguments all count).
func (sc Scenario) route(messages []map[string]any) (Scenario, bool) {
	if len(sc.Routes) == 0 {
		return Scenario{}, false
	}
	raw, err := json.Marshal(messages)
	if err != nil {
		return Scenario{}, false
	}
	for _, r := range sc.Routes {
		if r.Contains != "" && strings.Contains(string(raw), r.Contains) {
			return r.Scenario, true
		}
	}
	return Scenario{}, false
}

// contentText reads an OpenAI-shaped message's content field, which is
// either a plain string or an array of parts (opencode sends the latter,
// e.g. [{"type":"text","text":"…"}], whenever a message carries more than
// one text segment — a plan-mode system-reminder appended to the user's
// own prompt is one such case). Non-text parts (images, etc.) are skipped.
func contentText(content any) string {
	switch v := content.(type) {
	case string:
		return v
	case []any:
		var parts []string
		for _, p := range v {
			part, ok := p.(map[string]any)
			if !ok {
				continue
			}
			if text, ok := part["text"].(string); ok {
				parts = append(parts, text)
			}
		}
		return strings.Join(parts, "\n")
	default:
		return ""
	}
}

func wireCalls(calls []ToolCall) []map[string]any {
	out := make([]map[string]any, len(calls))
	for i, c := range calls {
		out[i] = map[string]any{"index": i, "id": c.ID, "type": "function",
			"function": map[string]any{"name": c.Name, "arguments": c.Arguments}}
	}
	return out
}

func join(parts []string) string {
	s := ""
	for _, p := range parts {
		s += p
	}
	return s
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
