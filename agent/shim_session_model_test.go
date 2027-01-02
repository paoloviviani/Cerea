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
	// too large to rewrite
	if code := send(`{"model":"`+claudeSideModel+`","x":"`+strings.Repeat("a", maxUsageRequestBody)+`"}`, "s1"); code != http.StatusRequestEntityTooLarge || hits != n {
		t.Errorf("a side call over the limit: %d, forwarded %v", code, hits != n)
	}
	// every other body is left alone
	for _, body := range []string{`{"model": "cheap",  "x":1}`, `not json`, ``} {
		if code := send(body, "s1"); code != 200 || got != body {
			t.Errorf("%q: %d, sent %q", body, code, got)
		}
	}
}

func TestShimTagsAClaudeRequestByItsSessionHeader(t *testing.T) {
	s, seen := tagShim(t)
	s.setSessionTag(func(id string) string { return "root-of-" + id })
	req := httptest.NewRequest(http.MethodPost, "/v1/messages", strings.NewReader(`{"model":"m"}`))
	req.Header.Set("X-Claude-Code-Session-Id", "c1")
	s.handler(httptest.NewRecorder(), req)
	if got := seen.Get("x-pystino-tag"); got != "root-of-c1" {
		t.Errorf("x-pystino-tag = %q", got)
	}
}
