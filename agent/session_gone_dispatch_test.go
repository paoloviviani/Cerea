package main

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"galopin/internal/backend"
)

type goneSessionBackend struct{ *fakeBackend }

func (goneSessionBackend) RenameSession(context.Context, string, string, string) (backend.Session, error) {
	return backend.Session{}, fmt.Errorf("renaming: %w", backend.ErrSessionNotFound)
}

func (goneSessionBackend) DeleteSession(context.Context, string, string) error { return nil }

// The engine's "no such session" is not_found, with a reason that tells it from an
// id galopin does not track.
func TestDeletedSessionIsNotFound(t *testing.T) {
	mc := newTestMachine(t, goneSessionBackend{&fakeBackend{}})
	w, err := mc.workspaces.Create("w", t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	mc.trackSession(w, backend.Session{ID: "ses_1"})
	_, operr := mc.Handle(context.Background(), "session.rename", json.RawMessage(`{"sessionId":"ses_1","title":"x"}`))
	if operr == nil || operr.Code != "not_found" || fmt.Sprint(operr.Details) != "map[reason:session_gone]" {
		t.Fatalf("error = %+v", operr)
	}

	// Deleted here, then synced by a client that has a view of it or has none.
	mc.trackSession(w, backend.Session{ID: "ses_2"})
	res, operr := mc.Handle(context.Background(), "session.sync", json.RawMessage(`{"sessionId":"ses_2"}`))
	if operr != nil {
		t.Fatalf("sync = %+v", operr)
	}
	current, _ := res.(map[string]any)["epoch"].(string)
	if current == "" {
		t.Fatalf("sync = %+v", res)
	}
	if _, operr = mc.Handle(context.Background(), "session.delete", json.RawMessage(`{"sessionId":"ses_2"}`)); operr != nil {
		t.Fatalf("delete = %+v", operr)
	}
	for _, epoch := range []string{"", current} {
		args := json.RawMessage(fmt.Sprintf(`{"sessionId":"ses_2","epoch":%q}`, epoch))
		_, operr = mc.Handle(context.Background(), "session.sync", args)
		if operr == nil || operr.Code != "not_found" || fmt.Sprint(operr.Details) != "map[reason:session_gone]" {
			t.Fatalf("sync with epoch %q: error = %+v", epoch, operr)
		}
	}
}
