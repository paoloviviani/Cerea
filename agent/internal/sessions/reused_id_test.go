package sessions

import (
	"context"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/policy"
)

func TestADeletedSessionsIDStartsWithAnEmptyTranscript(t *testing.T) {
	ctx := context.Background()
	m := New(&fakeBackend{}, policy.Default())
	m.Track("/w", backend.Session{ID: "s1"})
	msg := backend.Message{ID: "s1:t1:user", Role: "user"}
	ev := backend.BackendEvent{WorkspaceDir: "/w", SessionID: "s1", Event: backend.Event{Kind: backend.EventMessage, Message: &msg}}
	m.ApplyBackendEvent(ctx, ev)
	m.ForgetAsks("s1")
	m.ApplyBackendEvent(ctx, ev) // late: of the deleted session
	m.Track("/w", backend.Session{ID: "s1"})
	if m.HasMessages("s1") {
		t.Fatal("the new session shows the deleted one's transcript")
	}
	m.ApplyBackendEvent(ctx, ev)
	if !m.HasMessages("s1") {
		t.Fatal("the new session takes no events")
	}
}
