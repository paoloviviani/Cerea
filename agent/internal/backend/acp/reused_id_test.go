package acp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"galopin/internal/backend"
)

// goose numbers a new session after the newest one left, so a deleted session's
// id comes back: nothing of the old one may still be under it.
func TestADeletedSessionsIDStartsCleanWhenGivenOutAgain(t *testing.T) {
	r := newRegistry()
	old := r.getOrCreate("s1", "/w")
	r.delete("s1")
	if !old.deleted {
		t.Error("the deleted session's state is not marked")
	}
	r.getOrCreate("s1", "") // a late notification of the old session
	if !r.revive("s1") || r.revive("s1") {
		t.Fatal("revive should answer true once, for a deleted id")
	}
	if _, ok := r.get("s1"); ok {
		t.Error("the late notification's state is still there")
	}
	if _, ok := r.getOrCreateListed("s1", "/w"); !ok {
		t.Error("the new session is left out of listings")
	}
}

func TestReadingOrPromptingADeletedSessionDoesNotBringItBack(t *testing.T) {
	ctx := context.Background()
	b, _ := newBackend(t, withDelete)
	s, err := b.CreateSession(ctx, "/w", backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := b.DeleteSession(ctx, "/w", s.ID); err != nil {
		t.Fatal(err)
	}
	if n := listed(t, b); n != 0 {
		t.Fatalf("%d session(s) listed after the delete", n)
	}
	if _, err := b.Transcript(ctx, "/w", s.ID); err == nil {
		t.Error("Transcript of a deleted session answers")
	}
	if err := b.Prompt(ctx, "/w", s.ID, backend.Prompt{Text: "hello"}); err == nil {
		t.Error("Prompt of a deleted session is sent")
	}
	if n := listed(t, b); n != 0 {
		t.Fatalf("%d session(s) listed after it was read", n)
	}
}

// session/new means a new session, whether or not a delete of the id was confirmed.
func TestAnIDGivenOutAgainWithoutAConfirmedDeleteStartsClean(t *testing.T) {
	ctx := context.Background()
	same := func(fa *fakeAgent, id json.RawMessage, m string, _ map[string]any) bool {
		if m == "session/new" {
			fa.respond(id, map[string]any{"sessionId": "s1", "configOptions": []any{}})
			return true
		}
		return false
	}
	b, _ := newBackend(t, func(fa *fakeAgent) { fa.hook = same })
	// Only early notifications of a new session: that state stays.
	early := b.reg.getOrCreate("s1", "")
	early.commands = []backend.Command{{Name: "plan"}}
	if _, err := b.CreateSession(ctx, "/w", backend.CreateSessionOptions{}); err != nil {
		t.Fatal(err)
	}
	old, _ := b.reg.get("s1")
	if old != early || len(old.commands) != 1 {
		t.Fatal("the early notifications of a new session were dropped")
	}
	old.upsertMessage(backend.Message{ID: "s1:t1:user", Role: "user"})
	if _, err := b.CreateSession(ctx, "/w", backend.CreateSessionOptions{}); err != nil {
		t.Fatal(err)
	}
	now, _ := b.reg.get("s1")
	if now == old || len(now.messages) != 0 {
		t.Error("the new session carries the old one's transcript")
	}
	if !old.deleted {
		t.Error("the old state is not marked deleted")
	}
	if n := listed(t, b); n != 1 {
		t.Errorf("%d session(s) listed", n)
	}
}

// The end of a deleted session's turn leaves the new session's edit snapshots alone.
func TestAnOldTurnsEndKeepsTheNewSessionsDiffs(t *testing.T) {
	b, _ := newBackend(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(path, []byte("one\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := b.reg.getOrCreate("s1", dir)
	b.reg.delete("s1")
	b.reg.revive("s1")
	b.reg.getOrCreate("s1", dir)
	b.diffs.Begin("s1", "call1", dir, []string{path})
	ch := make(chan rpcMessage, 1)
	ch <- rpcMessage{}
	b.awaitPromptResult(dir, "s1", old, ch)
	if err := os.WriteFile(path, []byte("two\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	b.diffs.End("s1", "call1")
	if len(b.diffs.Diffs("s1")) != 1 {
		t.Fatal("the new session's edit snapshot was dropped")
	}
}
