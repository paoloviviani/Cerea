package sessions

import (
	"context"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/policy"
)

func TestADeletedSessionAnnouncesNoCommandsLeft(t *testing.T) {
	m := New(nil, policy.Default())
	m.Track("/w", backend.Session{ID: "root"})
	m.Track("/w", backend.Session{ID: "kid", ParentID: "root"})
	m.Track("/w", backend.Session{ID: "grandkid", ParentID: "kid"})
	for _, id := range []string{"kid", "grandkid"} {
		m.ApplyBackendEvent(context.Background(), backend.BackendEvent{SessionID: id, Event: backend.Event{
			Kind: backend.EventBackground, Background: backend.BackgroundWork{Running: 1}}})
		<-m.Events()
	}
	m.ForgetAsks("kid")
	for _, want := range []string{"grandkid", "kid"} {
		select {
		case env := <-m.Events():
			if env.SessionID != want || env.RootSessionID != "root" || env.Event.Kind != backend.EventBackground ||
				env.Event.Background != (backend.BackgroundWork{}) {
				t.Fatalf("envelope = %+v, want %s's counts at zero under root", env, want)
			}
		default:
			t.Fatalf("nothing announced for %s", want)
		}
	}
	select {
	case env := <-m.Events():
		t.Fatalf("unexpected envelope %+v", env)
	default:
	}
}
