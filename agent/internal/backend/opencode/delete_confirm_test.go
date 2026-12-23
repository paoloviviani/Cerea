package opencode

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"galopin/internal/attach"
	"galopin/internal/backend"
)

// What galopin holds for a session is dropped only once opencode confirmed the delete.
func TestDeleteSessionForgetsOnlyOnceConfirmed(t *testing.T) {
	for name, status := range map[string]int{"deleted": http.StatusOK, "refused": http.StatusInternalServerError} {
		b := deleteFake(t, status, `{}`)
		ref, ok := b.att.Put("ses_1", attach.Ref{Mime: "image/png"}, []byte("x"))
		if !ok {
			t.Fatal("put")
		}
		err := b.DeleteSession(context.Background(), "/ws", "ses_1")
		_, _, held := b.Attachment(context.Background(), "/ws", "ses_1", ref.SHA256)
		if (err == nil) != (status == http.StatusOK) || (held == nil) != (status != http.StatusOK) {
			t.Errorf("%s: err %v, attachment %v", name, err, held)
		}
	}
}

func TestDeleteSessionWithNoAnswerIsNotARefusal(t *testing.T) {
	b := New(Config{Hostname: "127.0.0.1", Port: 1, Password: "x"})
	if err := b.DeleteSession(context.Background(), "/ws", "ses_1"); !errors.Is(err, backend.ErrDeleteNoAnswer) {
		t.Fatalf("err = %v", err)
	}
}
