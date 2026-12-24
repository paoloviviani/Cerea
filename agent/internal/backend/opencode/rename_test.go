package opencode

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// opencode 2 answers a rename with no session.
func TestRenameSessionAnswersTheRenamedSession(t *testing.T) {
	title := "old"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPatch {
			title = "new"
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_, _ = io.WriteString(w, `{"data":{"id":"ses_1","title":"`+title+`"}}`)
	}))
	t.Cleanup(srv.Close)
	b := fakeServerBackend(t, srv)
	if err := b.setOverlay("ses_1", sessionOverlay{ModeID: "build", ModelID: "p/m", Effort: "high"}); err != nil {
		t.Fatal(err)
	}
	s, err := b.RenameSession(context.Background(), "/ws", "ses_1", "new")
	if err != nil {
		t.Fatal(err)
	}
	if s.ID != "ses_1" || s.Title != "new" || s.ModeID != "build" || s.ModelID != "p/m" || s.Effort != "high" {
		t.Fatalf("renamed session = %+v", s)
	}
}
