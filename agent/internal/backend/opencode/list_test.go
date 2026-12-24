package opencode

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestListSessionsSaysEachSessionsChoices(t *testing.T) {
	requests := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests++
		_, _ = io.WriteString(w, `{"data":[{"id":"ses_1","title":"a"},{"id":"ses_2","title":"b","parentID":"ses_1"}]}`)
	}))
	t.Cleanup(srv.Close)
	b := fakeServerBackend(t, srv)
	if err := b.setOverlay("ses_1", sessionOverlay{ModeID: "build", ModelID: "p/m", Effort: "high"}); err != nil {
		t.Fatal(err)
	}
	list, err := b.ListSessions(context.Background(), "/ws")
	if err != nil || len(list) != 2 {
		t.Fatalf("list = %+v, %v", list, err)
	}
	if s := list[0]; s.ModeID != "build" || s.ModelID != "p/m" || s.Effort != "high" {
		t.Fatalf("listed session = %+v", s)
	}
	if requests != 1 {
		t.Fatalf("%d requests to list, want 1", requests)
	}
}
