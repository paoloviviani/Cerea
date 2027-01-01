package opencode

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// A turn the database says is running, that this server does not run and that was
// written to lately, is another program's.
func TestOpenElsewhere(t *testing.T) {
	now := time.Now().UnixMilli()
	old := now - int64(time.Hour/time.Millisecond)
	for name, c := range map[string]struct {
		busy, idle, updated int64
		active              bool
		want                bool
	}{
		"running elsewhere":    {now, now - 1000, now, false, true},
		"running here":         {now, now - 1000, now, true, false},
		"ended":                {now - 1000, now, now, false, false},
		"left behind by crash": {old, 0, old, false, false},
		"long but writing":     {old, 0, now, false, true},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/session/ses_1":
				_, _ = fmt.Fprintf(w, `{"data":{"id":"ses_1","time":{"busy":%d,"idle":%d,"updated":%d}}}`, c.busy, c.idle, c.updated)
			case "/api/session/active":
				if c.active {
					_, _ = io.WriteString(w, `{"data":{"ses_1":{}}}`)
					return
				}
				_, _ = io.WriteString(w, `{"data":{}}`)
			default:
				http.NotFound(w, r)
			}
		}))
		if got := fakeServerBackend(t, srv).OpenElsewhere(context.Background(), "/w", "ses_1"); got != c.want {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
		srv.Close()
	}
}
