package opencode

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"galopin/internal/backend"
)

func TestA404OfTheSessionItselfIsErrSessionNotFound(t *testing.T) {
	ctx := context.Background()
	b := deleteFake(t, http.StatusNotFound, `{"_tag":"SessionNotFoundError"}`)
	ops := map[string]func() error{
		"get":    func() error { _, err := b.GetSession(ctx, "/ws", "ses_1"); return err },
		"rename": func() error { _, err := b.RenameSession(ctx, "/ws", "ses_1", "a"); return err },
		"mode":   func() error { _, err := b.SetMode(ctx, "/ws", "ses_1", "build"); return err },
		"sync":   func() error { _, err := b.Transcript(ctx, "/ws", "ses_1"); return err },
		"stop":   func() error { return b.Cancel(ctx, "/ws", "ses_1") },
	}
	for name, op := range ops {
		if err := op(); !errors.Is(err, backend.ErrSessionNotFound) {
			t.Errorf("%s: %v", name, err)
		}
	}
	other := deleteFake(t, http.StatusNotFound, `{"_tag":"MessageNotFoundError"}`)
	if _, err := other.GetSession(ctx, "/ws", "ses_1"); errors.Is(err, backend.ErrSessionNotFound) {
		t.Error("a 404 of something else in the session says the session is gone")
	}
}
