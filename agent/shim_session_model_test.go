package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestShimPutsSideCallsOnTheSessionsModel(t *testing.T) {
	var got string
	var length int64
	hits := 0
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got, length = string(b), r.ContentLength
		hits++
	}))
	defer up.Close()
	path := filepath.Join(t.TempDir(), "credentials.json")
	creds := &credentials{Gateway: up.URL + "/v1", AccessToken: "t", ExpiresIn: 3600, ObtainedAt: time.Now().Unix()}
	s := newShim(creds, path, statusPathFor(path), 41871)
	s.setSessionModel(func(id string) string { return map[string]string{"s1": "private"}[id] })
	send := func(body, session string) int {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/v1/messages", strings.NewReader(body))
		if session != "" {
			req.Header.Set("X-Claude-Code-Session-Id", session)
		}
		w := httptest.NewRecorder()
		got = ""
		s.handler(w, req)
		return w.Code
	}
	side := `{"model":"` + claudeSideModel + `","messages":[{"role":"user","content":"a <b> & 12345678901234567890"}]}`
	if code := send(side, "s1"); code != 200 || !strings.Contains(got, `"model":"private"`) || strings.Contains(got, claudeSideModel) {
		t.Errorf("code %d, sent %s", code, got)
	}
	if !strings.Contains(got, `12345678901234567890`) || int64(len(got)) != length {
		t.Errorf("the rest changed, or its length (%d): %s", length, got)
	}
	n := hits
	if code := send(side, "unknown"); code != http.StatusBadRequest || hits != n {
		t.Errorf("a side call of an unknown session: %d, forwarded %v", code, hits != n)
	}
	// every other body is left alone
	for _, body := range []string{`{"model": "cheap",  "x":1}`, `not json`, ``} {
		if code := send(body, "s1"); code != 200 || got != body {
			t.Errorf("%q: %d, sent %q", body, code, got)
		}
	}
}
