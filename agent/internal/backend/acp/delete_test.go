package acp

import (
	"context"
	"encoding/json"
	"errors"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"

	"galopin/internal/backend"
)

// DeleteSession says nil only when the agent confirmed the session is gone, and
// keeps everything it holds for it otherwise.

func withDelete(fa *fakeAgent) {
	fa.capsFn = func(c map[string]any) { sessCaps(c)["delete"] = map[string]any{} }
}

// answer makes the fake agent fail method with e (nil: succeed), and lists "old".
func answer(method string, e *rpcError) func(*fakeAgent, json.RawMessage, string, map[string]any) bool {
	return func(fa *fakeAgent, id json.RawMessage, m string, _ map[string]any) bool {
		if m == "session/list" {
			fa.respond(id, map[string]any{"sessions": []any{map[string]any{"sessionId": "old", "cwd": "/w"}}})
			return true
		}
		if m == method && e != nil {
			_ = fa.conn.respond(id, nil, e)
			return true
		}
		return false
	}
}

func listed(t *testing.T, b *Backend) int {
	t.Helper()
	got, err := b.ListSessions(context.Background(), "/w")
	if err != nil {
		t.Fatal(err)
	}
	return len(got)
}

func TestDeleteSessionIsConfirmedByTheAgent(t *testing.T) {
	data := func(v any) json.RawMessage { b, _ := json.Marshal(v); return b }
	for name, e := range map[string]*rpcError{
		"done":                 nil,
		"ACP unknown session":  {Code: -32002, Message: "Resource not found"},
		"goose unknown":        {Code: -32603, Message: "Internal error", Data: data("Session not found")},
		"Vibe 3.1.3 unknown":   {Code: -32603, Message: "Internal error", Data: data(map[string]any{"details": "Session not found: old"})},
		"newer unknown answer": {Code: -32602, Message: "Session not found: old"},
	} {
		b, fa := newBackend(t, withDelete, func(fa *fakeAgent) { fa.hook = answer("session/delete", e) })
		listed(t, b)
		if err := b.DeleteSession(context.Background(), "/w", "old"); err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if n := listed(t, b); n != 0 {
			t.Errorf("%s: the deleted session is listed", name)
		}
		if len(fa.called("session/close")) != 1 || len(fa.called("session/delete")) != 1 {
			t.Errorf("%s: close/delete = %d/%d", name, len(fa.called("session/close")), len(fa.called("session/delete")))
		}
	}
}

func TestDeleteSessionKeepsTheSessionUnlessConfirmed(t *testing.T) {
	cases := map[string]struct {
		caps  func(*fakeAgent)
		err   *rpcError
		want  error
		words string
	}{
		"refused":         {withDelete, &rpcError{Code: -32603, Message: "disk is read-only"}, nil, "disk is read-only"},
		"no such method":  {withDelete, &rpcError{Code: -32601, Message: "method not found"}, backend.ErrDeleteUnsupported, ""},
		"connection lost": {withDelete, &rpcError{Code: -32000, Message: "closed", lost: true}, backend.ErrDeleteNoAnswer, ""},
		"not advertised":  {func(*fakeAgent) {}, nil, backend.ErrDeleteUnsupported, ""},
	}
	for name, c := range cases {
		b, fa := newBackend(t, c.caps, func(fa *fakeAgent) {
			// "lost" is not on the wire: the hook answers it from this side below.
			if c.err == nil || !c.err.lost {
				fa.hook = answer("session/delete", c.err)
			} else {
				fa.hook = func(fa *fakeAgent, id json.RawMessage, m string, p map[string]any) bool {
					if m == "session/delete" {
						return true // never answered
					}
					return answer("", nil)(fa, id, m, p)
				}
			}
		})
		listed(t, b)
		ctx := context.Background()
		if c.err != nil && c.err.lost {
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			go func() {
				for len(fa.called("session/delete")) == 0 {
				}
				cancel()
			}()
		}
		err := b.DeleteSession(ctx, "/w", "old")
		switch {
		case err == nil:
			t.Errorf("%s: reported as deleted", name)
		case c.want != nil && !errors.Is(err, c.want):
			t.Errorf("%s: %v, want %v", name, err, c.want)
		case c.want == nil && (errors.Is(err, backend.ErrDeleteNoAnswer) || !strings.Contains(err.Error(), c.words)):
			t.Errorf("%s: %v", name, err)
		}
		if _, ok := b.reg.get("old"); !ok || b.reg.isGone("old") || listed(t, b) != 1 {
			t.Errorf("%s: the session was forgotten", name)
		}
		if name == "not advertised" && (len(fa.called("session/close")) != 0 || len(fa.called("session/delete")) != 0) {
			t.Errorf("%s: something was sent", name)
		}
	}
}

func TestDeleteSessionWithNoAgentIsNotConfirmed(t *testing.T) {
	b, _ := newBackend(t, withDelete)
	b.reg.getOrCreate("old", "/w")
	b.mu.Lock()
	b.conn = nil
	b.mu.Unlock()
	if err := b.DeleteSession(context.Background(), "/w", "old"); !errors.Is(err, backend.ErrDeleteNoAnswer) {
		t.Fatalf("err = %v", err)
	}
	if _, ok := b.reg.get("old"); !ok {
		t.Fatal("forgotten")
	}
}

func TestAFailedCloseAloneIsNotAFailedDelete(t *testing.T) {
	b, _ := newBackend(t, withDelete, func(fa *fakeAgent) {
		fa.hook = answer("session/close", &rpcError{Code: -32603, Message: "no"})
	})
	b.reg.getOrCreate("old", "/w")
	if err := b.DeleteSession(context.Background(), "/w", "old"); err != nil {
		t.Fatal(err)
	}
}

// A session closed for a delete that then failed is opened again before its next prompt.
func TestAClosedButNotDeletedSessionIsReopened(t *testing.T) {
	b, _ := newBackend(t, withDelete, func(fa *fakeAgent) {
		fa.hook = answer("session/delete", &rpcError{Code: -32603, Message: "no"})
	})
	ctx := context.Background()
	s, err := b.CreateSession(ctx, "/w", backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := b.DeleteSession(ctx, "/w", s.ID); err == nil {
		t.Fatal("deleted")
	}
	st, _ := b.reg.get(s.ID)
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.active {
		t.Fatal("still counted as held by the agent")
	}
}

func TestDeleteSessionWithTheExtension(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.DeleteExtension = true })
	b.reg.getOrCreate("old", "/w")
	if err := b.DeleteSession(context.Background(), "/w", "old"); err != nil {
		t.Fatal(err)
	}
	// Never closed first: Vibe's delete needs the live session to know what it saved.
	if len(fa.called("_session/delete")) != 1 || len(fa.called("session/close")) != 0 || len(fa.called("session/delete")) != 0 {
		t.Fatalf("extension/close/delete = %d/%d/%d", len(fa.called("_session/delete")), len(fa.called("session/close")), len(fa.called("session/delete")))
	}
}

func TestAnExtensionTheAgentDoesNotKnowLeavesTheSessionHeld(t *testing.T) {
	b, fa := newTestBackendCfg(t, false, func(c *Config) { c.DeleteExtension = true })
	fa.hook = answer("_session/delete", &rpcError{Code: -32601, Message: "Method not found"})
	st := b.reg.getOrCreate("old", "/w")
	st.mu.Lock()
	st.active = true
	st.mu.Unlock()
	if err := b.DeleteSession(context.Background(), "/w", "old"); !errors.Is(err, backend.ErrDeleteUnsupported) {
		t.Fatal(err)
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if !st.active {
		t.Fatal("nothing was done, so the agent still holds it")
	}
}

// A delete running while a listing is read must not be undone by the listing.
func TestAListingDoesNotBringBackASessionDeletedMeanwhile(t *testing.T) {
	r := newRegistry()
	for round := 0; round < 2000; round++ {
		id := strconv.Itoa(round)
		var wg sync.WaitGroup
		start := make(chan struct{})
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				for range 20 {
					r.getOrCreateListed(id, "/w")
				}
			}()
		}
		close(start)
		runtime.Gosched()
		r.delete(id)
		wg.Wait()
		if _, ok := r.get(id); ok {
			t.Fatalf("round %d: the deleted session is back", round)
		}
	}
}

func TestListingsSayWhenTheyAreNotWhole(t *testing.T) {
	ctx := context.Background()
	pages := func(fail bool) func(*fakeAgent) {
		return func(fa *fakeAgent) {
			fa.hook = func(fa *fakeAgent, id json.RawMessage, m string, p map[string]any) bool {
				if m != "session/list" {
					return false
				}
				if fail && getStr(p, "cursor") != "" {
					_ = fa.conn.respond(id, nil, &rpcError{Code: -32603, Message: "no"})
					return true
				}
				fa.respond(id, map[string]any{"sessions": []any{}, "nextCursor": "more"})
				return true
			}
		}
	}
	for name, fail := range map[string]bool{"page limit": false, "later page failed": true} {
		b, _ := newBackend(t, pages(fail))
		if _, whole, err := b.ListSessionsComplete(ctx, "/w"); err != nil || whole {
			t.Errorf("%s: whole %v err %v", name, whole, err)
		}
	}
	b, _ := newBackend(t)
	if _, whole, err := b.ListSessionsComplete(ctx, "/w"); err != nil || !whole || b.ListsFromMemory() {
		t.Errorf("a whole listing: whole %v err %v", whole, err)
	}
	b, _ = newBackend(t, withCaps(func(c map[string]any) { delete(sessCaps(c), "list") }))
	if !b.ListsFromMemory() {
		t.Error("an agent with no session/list lists from memory")
	}
}
