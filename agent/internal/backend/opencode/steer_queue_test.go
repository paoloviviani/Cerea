package opencode

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"galopin/internal/backend"
)

// sse feeds one opencode 2.x event through the backend's SSE handler and returns what it emitted.
func sse(b *Backend, typ string, data map[string]any) []backend.BackendEvent {
	raw, _ := json.Marshal(map[string]any{"type": typ, "created": 1, "data": data})
	out := make(chan backend.BackendEvent, 32)
	b.handleSSEData(context.Background(), string(raw), out)
	close(out)
	var evs []backend.BackendEvent
	for e := range out {
		evs = append(evs, e)
	}
	return evs
}

func userItem(text string) map[string]any {
	return map[string]any{"type": "user", "delivery": "steer", "payload": map[string]any{"text": text}}
}

// queueEvents keeps the queue announcements among evs.
func queueEvents(evs []backend.BackendEvent) []backend.BackendEvent {
	var q []backend.BackendEvent
	for _, e := range evs {
		if e.Event.Kind == backend.EventQueue {
			q = append(q, e)
		}
	}
	return q
}

// Issue #391: a prompt steered into a running turn sits in opencode's inbox until the engine takes
// it, and opencode says nothing else about it, so the transcript showed nothing for the whole wait.
// The backend must announce it as waiting the moment it is enqueued, and hand it over as a normal
// message (with its clientMessageId, no duplicate) when it is delivered.
func TestSteeredPromptIsAnnouncedWaitingUntilDelivered(t *testing.T) {
	b := New(Config{})
	b.recordExactClientMessageID("msg_steer", "client-1")

	evs := sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "ses_1", "inboxID": "msg_steer", "item": userItem("also check the tests")})
	q := queueEvents(evs)
	if len(q) != 1 {
		t.Fatalf("enqueue announced %d queue events, want 1 (events: %+v)", len(q), evs)
	}
	got := q[0].Event.Queued
	if len(got) != 1 || got[0].ID != "client-1" || got[0].Text != "also check the tests" {
		t.Fatalf("queued = %+v, want the prompt under its clientMessageId", got)
	}

	evs = sse(b, "session.inbox.delivered", map[string]any{"sessionID": "ses_1", "inboxID": "msg_steer"})
	q = queueEvents(evs)
	if len(q) != 1 || len(q[0].Event.Queued) != 0 {
		t.Fatalf("delivery must clear the queue, got %+v", q)
	}
	var msgs int
	for _, e := range evs {
		if e.Event.Kind == backend.EventMessage {
			msgs++
		}
	}
	if msgs == 0 {
		t.Fatalf("delivery produced no message event: %+v", evs)
	}
}

func lastQueue(t *testing.T, evs []backend.BackendEvent) []backend.QueuedPrompt {
	t.Helper()
	q := queueEvents(evs)
	if len(q) == 0 {
		t.Fatalf("no queue event in %+v", evs)
	}
	return q[len(q)-1].Event.Queued
}

// Two steered prompts wait in the order they were sent; a subagent's report and galopin's own
// preface never show as the user's waiting messages; a prompt another client sent is listed under
// its inbox id.
func TestWaitingPromptsKeepOrderAndSkipSyntheticItems(t *testing.T) {
	b := New(Config{})
	b.recordExactClientMessageID("msg_a", "c-a")
	sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_a", "item": userItem("first")})
	sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_rep", "item": map[string]any{"type": "synthetic", "payload": map[string]any{"text": "report"}}})
	got := lastQueue(t, sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_b", "item": userItem("second")}))
	if len(got) != 2 || got[0].ID != "c-a" || got[1].ID != "msg_b" || got[1].Text != "second" {
		t.Fatalf("queued = %+v, want c-a then msg_b only", got)
	}
	// delivering the first leaves the second waiting, no duplicate of the first
	got = lastQueue(t, sse(b, "session.inbox.delivered", map[string]any{"sessionID": "s", "inboxID": "msg_a"}))
	if len(got) != 1 || got[0].ID != "msg_b" {
		t.Fatalf("after delivery queued = %+v, want only msg_b", got)
	}
}

// A cancelled prompt (session.dequeue, or opencode itself) leaves the list and never becomes a message.
func TestCancelledSteeredPromptLeavesTheQueue(t *testing.T) {
	b := New(Config{})
	sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_x", "item": userItem("never mind")})
	evs := sse(b, "session.inbox.cancelled", map[string]any{"sessionID": "s", "inboxID": "msg_x"})
	if got := lastQueue(t, evs); len(got) != 0 {
		t.Fatalf("queued = %+v, want empty", got)
	}
	for _, e := range evs {
		if e.Event.Kind == backend.EventMessage {
			t.Fatalf("a cancelled prompt produced a message: %+v", e)
		}
	}
	// a late delivery of it is ignored
	if evs := sse(b, "session.inbox.delivered", map[string]any{"sessionID": "s", "inboxID": "msg_x"}); len(evs) != 0 {
		t.Fatalf("late delivery emitted %+v", evs)
	}
}

// A Stop drops what waits.
func TestInterruptClearsTheQueue(t *testing.T) {
	b := New(Config{})
	sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_x", "item": userItem("hi")})
	if got := lastQueue(t, sse(b, "session.execution.interrupted", map[string]any{"sessionID": "s", "reason": "user"})); len(got) != 0 {
		t.Fatalf("queued = %+v after a stop, want empty", got)
	}
}

// session.dequeue cancels the inbox item opencode holds, found by clientMessageId; one already
// delivered (or never waiting) is ErrNotQueued.
func TestDequeueCancelsTheInboxItem(t *testing.T) {
	var method, path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method, path = r.Method, r.URL.Path
		_, _ = io.WriteString(w, `{"data":{}}`)
	}))
	defer srv.Close()
	host, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	b := New(Config{Hostname: host, Port: port, Password: "x"})
	b.recordExactClientMessageID("msg_x", "c-x")
	sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_x", "item": userItem("hi")})
	if err := b.Dequeue(context.Background(), "", "s", "c-x"); err != nil {
		t.Fatal(err)
	}
	if method != http.MethodDelete || path != "/api/session/s/inbox/msg_x" {
		t.Fatalf("request = %s %s", method, path)
	}
	if err := b.Dequeue(context.Background(), "", "s", "nope"); !errors.Is(err, backend.ErrNotQueued) {
		t.Fatalf("err = %v, want ErrNotQueued", err)
	}
}

func TestPromptSupportsQueueDelivery(t *testing.T) {
	var deliveries []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/prompt") {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			deliveries = append(deliveries, getStr(body, "delivery"))
		}
		_, _ = io.WriteString(w, `{"data":{}}`)
	}))
	defer srv.Close()
	host, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	b := New(Config{Hostname: host, Port: port, Password: "x"})
	if err := b.Prompt(context.Background(), "/work", "s", backend.Prompt{Text: "first", Delivery: "queue"}); err != nil {
		t.Fatal(err)
	}
	if err := b.Prompt(context.Background(), "/work", "s", backend.Prompt{Text: "second"}); err != nil {
		t.Fatal(err)
	}
	if len(deliveries) != 2 || deliveries[0] != "queue" || deliveries[1] != "steer" {
		t.Fatalf("deliveries = %v, want [queue steer]", deliveries)
	}
}

func TestSendQueuedNowInterruptsAndPreservesOtherQueuedPrompts(t *testing.T) {
	type call struct {
		method   string
		path     string
		text     string
		delivery string
	}
	var calls []call
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := call{method: r.Method, path: r.URL.Path}
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/prompt") {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			c.text = getStr(body, "text")
			c.delivery = getStr(body, "delivery")
		}
		calls = append(calls, c)
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	defer srv.Close()
	host, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)
	b := New(Config{Hostname: host, Port: port, Password: "x"})
	b.recordExactClientMessageID("msg_1", "c-1")
	b.recordExactClientMessageID("msg_2", "c-2")
	b.recordExactClientMessageID("msg_3", "c-3")

	queueItem := func(text string) map[string]any {
		return map[string]any{"type": "user", "delivery": "queue", "payload": map[string]any{"text": text}}
	}
	sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_1", "item": queueItem("first")})
	sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_2", "item": queueItem("second")})
	sse(b, "session.inbox.enqueued", map[string]any{"sessionID": "s", "inboxID": "msg_3", "item": queueItem("third")})

	if err := b.SendQueuedNow(context.Background(), "/work", "s", "c-2"); err != nil {
		t.Fatal(err)
	}
	// Expect deletes, interrupt, then prompt for "second" (steer), then "first" and "third" re-queued.
	var prompts []call
	sawInterrupt := false
	for _, c := range calls {
		if c.method == http.MethodPost && c.path == "/api/session/s/interrupt" {
			sawInterrupt = true
		}
		if c.method == http.MethodPost && c.path == "/api/session/s/prompt" {
			prompts = append(prompts, c)
		}
	}
	if !sawInterrupt {
		t.Fatalf("expected interrupt before forcing queued prompt, calls = %+v", calls)
	}
	if len(prompts) != 3 ||
		prompts[0].text != "second" || prompts[0].delivery != "steer" ||
		prompts[1].text != "first" || prompts[1].delivery != "queue" ||
		prompts[2].text != "third" || prompts[2].delivery != "queue" {
		t.Fatalf("prompts = %+v, want second(steer), first(queue), third(queue)", prompts)
	}
	if err := b.SendQueuedNow(context.Background(), "/work", "s", "missing"); !errors.Is(err, backend.ErrNotQueued) {
		t.Fatalf("missing id err = %v, want ErrNotQueued", err)
	}
}
