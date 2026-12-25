package opencode

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"galopin/internal/backend"
)

func todoPartEvent(status string, input map[string]any) map[string]any {
	return map[string]any{"part": map[string]any{
		"id": "msg_1:call_1", "messageID": "msg_1", "sessionID": "ses_1", "type": "tool", "callID": "call_1", "tool": "todowrite",
		"state": map[string]any{"status": status, "input": input},
	}}
}

func todoInput() map[string]any {
	return map[string]any{"todos": []any{
		map[string]any{"content": "a", "status": "in_progress", "priority": "high"},
		map[string]any{"content": "b", "status": "pending", "priority": "low"},
		map[string]any{"content": "c", "status": "weird"},
	}}
}

// opencode 2 has no todo.updated: a todowrite call (running or completed)
// carries the whole list in its input and becomes a todo event after its part.
func TestTranslateTodowritePartEmitsTodos(t *testing.T) {
	b := New(Config{})
	for _, status := range []string{"running", "completed"} {
		evs := b.translateEvent("/ws", "message.part.updated", todoPartEvent(status, todoInput()))
		if len(evs) != 2 || evs[0].Event.Kind != backend.EventPart || evs[1].Event.Kind != backend.EventTodo {
			t.Fatalf("%s: events = %+v", status, evs)
		}
		got := evs[1].Event.Todos
		if len(got) != 3 || got[0].Content != "a" || got[0].Status != backend.TodoInProgress || got[0].Priority != "high" ||
			got[1].Status != backend.TodoPending || got[2].Status != backend.TodoPending {
			t.Errorf("%s: todos = %+v", status, got)
		}
		if evs[1].SessionID != "ses_1" {
			t.Errorf("session = %q", evs[1].SessionID)
		}
	}
}

// pending (no input yet), a failed call and other tools make no todo event; an
// empty list is a real list (cleared).
func TestTranslateTodowriteOnlyRealLists(t *testing.T) {
	b := New(Config{})
	for _, status := range []string{"pending", "error"} {
		if evs := b.translateEvent("/ws", "message.part.updated", todoPartEvent(status, todoInput())); len(evs) != 1 {
			t.Errorf("%s: %d events, want just the part", status, len(evs))
		}
	}
	other := todoPartEvent("completed", todoInput())
	other["part"].(map[string]any)["tool"] = "read"
	if evs := b.translateEvent("/ws", "message.part.updated", other); len(evs) != 1 {
		t.Errorf("read part made %d events", len(evs))
	}
	evs := b.translateEvent("/ws", "message.part.updated", todoPartEvent("completed", map[string]any{"todos": []any{}}))
	if len(evs) != 2 || evs[1].Event.Todos == nil || len(evs[1].Event.Todos) != 0 {
		t.Errorf("empty list: %+v", evs)
	}
}

// 1.x (and anything else that still emits it) keeps working.
func TestTranslateTodoUpdatedFallback(t *testing.T) {
	b := New(Config{})
	evs := b.translateEvent("/ws", "todo.updated", map[string]any{"todos": []any{
		map[string]any{"id": "1", "content": "x", "status": "completed", "priority": "medium"},
	}})
	if len(evs) != 1 || evs[0].Event.Kind != backend.EventTodo || evs[0].Event.Todos[0].Status != backend.TodoCompleted {
		t.Fatalf("events = %+v", evs)
	}
}

// A reload reads the list back from the latest todowrite call in the stored
// messages (2.x shapes, as the real server answered them).
func TestTranscriptTodosFromLatestTodowrite(t *testing.T) {
	call := func(id, content string, status string) string {
		return `{"id":"` + id + `","type":"assistant","agent":"build","model":{"id":"m","providerID":"p"},"time":{"created":2000},"content":[{"type":"tool","id":"call_` + id + `","name":"todowrite","state":{"status":"` + status + `","input":{"todos":[{"content":"` + content + `","priority":"high","status":"pending"}]},"content":[{"type":"text","text":"Todos updated"}]},"time":{"created":1,"ran":2,"completed":3}}]}`
	}
	msgs := `[{"id":"msg_0","type":"user","text":"hi","time":{"created":1000}},` +
		call("msg_1", "old", "completed") + `,` + call("msg_2", "new", "completed") + `,` + call("msg_3", "failed", "error") + `]`
	b, _ := historyFake(t, msgs, "", "")
	tr, err := b.Transcript(context.Background(), "/ws", "ses_1")
	if err != nil {
		t.Fatal(err)
	}
	if len(tr.Todos) != 1 || tr.Todos[0].Content != "new" {
		t.Fatalf("Todos = %+v, want the latest successful list", tr.Todos)
	}
	// no todowrite at all: still the empty, never-nil wire list
	b, _ = historyFake(t, `[{"id":"msg_0","type":"user","text":"hi","time":{"created":1000}}]`, "", "")
	tr, _ = b.Transcript(context.Background(), "/ws", "ses_1")
	if len(tr.Todos) != 0 {
		t.Errorf("Todos = %+v", tr.Todos)
	}
}

// galopin opts in to opencode 2's off-by-default todo tool on every start, in
// the config layer, and the floor still never names todowrite at the top level
// or in a subagent block.
func TestChildEnvEnablesTodoToolAndFloorStaysClean(t *testing.T) {
	env, err := childEnv(Config{Env: []string{"PATH=/bin"}, BackgroundSubagents: true})
	if err != nil {
		t.Fatal(err)
	}
	var content map[string]any
	found := false
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, "OPENCODE_CONFIG_CONTENT="); ok {
			found = true
			if err := json.Unmarshal([]byte(v), &content); err != nil {
				t.Fatal(err)
			}
		}
	}
	if !found || !getBool(getMap(content, "experimental"), "todo") {
		t.Fatalf("no experimental.todo in the content layer: %v", content)
	}

	body, err := floorBackend(true).floorConfig(todoToolConfig(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body, `"experimental":{"subagent_join":true,"todo":true}`) {
		t.Errorf("floor config dropped the flag: %s", body)
	}
	if strings.Contains(body, "todowrite") {
		t.Errorf("the floor names todowrite: %s", body)
	}
}
