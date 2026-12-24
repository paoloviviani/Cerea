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
	m.TrackNew("/w", backend.Session{ID: "s1"})
	if m.HasMessages("s1") {
		t.Fatal("the new session shows the deleted one's transcript")
	}
	m.ApplyBackendEvent(ctx, ev)
	if !m.HasMessages("s1") {
		t.Fatal("the new session takes no events")
	}
}

// A listing read before the delete must not bring the session back; only a
// session the engine has just created does.
func TestOnlyANewSessionRevivesADeletedID(t *testing.T) {
	ctx := context.Background()
	m := New(&fakeBackend{}, policy.Default())
	m.Track("/w", backend.Session{ID: "s1"})
	msg := backend.Message{ID: "s1:t1:user", Role: "user"}
	ev := backend.BackendEvent{WorkspaceDir: "/w", SessionID: "s1", Event: backend.Event{Kind: backend.EventMessage, Message: &msg}}
	m.ForgetAsks("s1")
	m.Track("/w", backend.Session{ID: "s1"}) // a stale listing
	m.ApplyBackendEvent(ctx, ev)
	if m.HasMessages("s1") {
		t.Fatal("a listed session revived the deleted one")
	}
	m.TrackNew("/w", backend.Session{ID: "s1"})
	m.ApplyBackendEvent(ctx, ev)
	if !m.HasMessages("s1") {
		t.Fatal("the new session takes no events")
	}
}

// An id can be given out again without a confirmed delete.
func TestANewSessionStartsCleanWithoutADelete(t *testing.T) {
	ctx := context.Background()
	m := New(&fakeBackend{}, policy.Default())
	m.Track("/w", backend.Session{ID: "s1"})
	msg := backend.Message{ID: "s1:t1:user", Role: "user"}
	m.ApplyBackendEvent(ctx, backend.BackendEvent{WorkspaceDir: "/w", SessionID: "s1", Event: backend.Event{Kind: backend.EventMessage, Message: &msg}})
	m.TrackNew("/w", backend.Session{ID: "s1"})
	if m.HasMessages("s1") {
		t.Fatal("the new session shows the old one's transcript")
	}
}

func TestSyncOfADeletedSessionDoesNotAskTheBackend(t *testing.T) {
	fb := &fakeBackend{}
	m := New(fb, policy.Default())
	m.Track("/w", backend.Session{ID: "s1"})
	m.ForgetAsks("s1")
	// A fresh read, and an open viewer resuming from its cursor.
	for _, epoch := range []string{"", m.epoch} {
		if res, err := m.Sync(context.Background(), "s1", epoch, 0); err != ErrDeletedSession {
			t.Fatalf("sync = %+v, %v, want ErrDeletedSession", res, err)
		}
	}
	if fb.transcriptCalls != 0 {
		t.Fatalf("%d transcript call(s)", fb.transcriptCalls)
	}
}
