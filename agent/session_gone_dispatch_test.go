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
}
