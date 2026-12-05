package main

import (
	"testing"

	"galopin/internal/backend"
)

// opencode 2 ships its todo tool off; galopin turns it on (experimental.todo in
// the config layer). The call asks for no permission (nothing to answer, no
// card on Ask), its input is the whole list, and galopin turns that into a todo
// event live and into Transcript.Todos on a reload. Verified on 2.4.4.
func TestTodowriteFillsTheTasksList(t *testing.T) {
	r := newPermRig(t, permRigOpts{})
	s := r.session("todos", "")
	ask, part, mark := r.tryCall(s, "todowrite", map[string]any{"todos": []map[string]any{
		{"content": "write it", "status": "in_progress", "priority": "high"},
		{"content": "test it", "status": "pending", "priority": "medium"},
	}})
	if ask != nil {
		t.Fatalf("todowrite raised a card: %+v", ask)
	}
	if part == nil || part.ToolStatus != backend.ToolCompleted {
		t.Fatalf("todowrite did not run (tool off?): %+v", part)
	}
	var todos []backend.Todo
	for _, e := range r.hub.since(mark) {
		if e.SessionID == s.ID && e.Event.Kind == backend.EventTodo {
			todos = e.Event.Todos
		}
	}
	if len(todos) != 2 || todos[0].Content != "write it" || todos[0].Status != backend.TodoInProgress || todos[1].Status != backend.TodoPending {
		t.Fatalf("live todo event = %+v", todos)
	}
	r.idle(s, mark)
	tr, err := r.oc.Transcript(r.ctx, r.work, s.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(tr.Todos) != 2 || tr.Todos[1].Content != "test it" {
		t.Fatalf("reload Todos = %+v", tr.Todos)
	}
}
