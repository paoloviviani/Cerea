package acp

import (
	"context"
	"errors"
	"testing"

	"galopin/internal/backend"
)

func TestUnknownSessionIsErrSessionNotFound(t *testing.T) {
	_, err := (&Backend{reg: newRegistry()}).GetSession(context.Background(), "/ws", "ses_1")
	if !errors.Is(err, backend.ErrSessionNotFound) || err.Error() != `acp: unknown session "ses_1"` {
		t.Fatalf("err = %v", err)
	}
}
