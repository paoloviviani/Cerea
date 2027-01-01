package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/files"
	"galopin/internal/policy"
)

func gitWorkspaceSession(t *testing.T, mc *machine, sessionID string) string {
	t.Helper()
	dir := t.TempDir()
	for _, args := range [][]string{{"init", "-q"}, {"config", "user.email", "t@example.com"}, {"config", "user.name", "t"}} {
		if out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"add", "-A"}, {"commit", "-q", "-m", "init"}} {
		if out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	w, err := mc.workspaces.Create("ws", dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	mc.trackSession(w, backend.Session{ID: sessionID})
	return dir
}

func changesFor(t *testing.T, mc *machine, args string) map[string]any {
	t.Helper()
	res, operr := mc.Handle(context.Background(), "session.changes", json.RawMessage(args))
	if operr != nil {
		t.Fatalf("session.changes %s: %+v", args, operr)
	}
	raw, _ := json.Marshal(res)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return out
}

func fileNamed(res map[string]any, path string) map[string]any {
	for _, f := range res["files"].([]any) {
		if m := f.(map[string]any); m["path"] == path {
			return m
		}
	}
	return nil
}

func TestSessionChangesAnswersATurnFromGitWhateverWroteTheFiles(t *testing.T) {
	mc := newTestMachine(t, &fakeBackend{})
	mc.files = files.New([]string{"hidden.txt"})
	dir := gitWorkspaceSession(t, mc, "s1")
	ctx := context.Background()

	mc.beginTurn(ctx, "s1", dir)
	mc.observeTurn("s1", backend.Event{Kind: backend.EventMessage, Message: &backend.Message{ID: "m1", Role: "assistant"}})
	_ = os.WriteFile(filepath.Join(dir, "a.txt"), []byte("one\ntwo\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "shell.txt"), []byte("by a shell\n"), 0o644) // no tool event
	_ = os.WriteFile(filepath.Join(dir, "id_rsa"), []byte("PRIVATE\n"), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "hidden.txt"), []byte("HIDDEN\n"), 0o600)
	mc.observeTurn("s1", backend.Event{Kind: backend.EventStatus, Status: backend.StatusIdle})

	res := changesFor(t, mc, `{"sessionId":"s1","messageId":"m1"}`)
	if res["source"] != "git" || res["scope"] != "turn" || res["running"] != false {
		t.Fatalf("res = %v", res)
	}
	if f := fileNamed(res, "a.txt"); f == nil || f["before"] != "one\n" || f["after"] != "one\ntwo\n" {
		t.Errorf("a.txt = %v", f)
	}
	if f := fileNamed(res, "shell.txt"); f == nil || f["status"] != "added" {
		t.Errorf("shell.txt = %v", f)
	}
	// The built-in list hides nothing from the user (ADR 0180); --file-deny does.
	if f := fileNamed(res, "id_rsa"); f == nil || f["after"] != "PRIVATE\n" {
		t.Errorf("id_rsa = %v, want it shown", f)
	}
	if f := fileNamed(res, "hidden.txt"); f == nil || f["redacted"] != true || f["after"] == "HIDDEN\n" {
		t.Errorf("hidden.txt = %v, want listed but never read", f)
	}
}

func TestSessionChangesFallsBackToUncommittedForATurnItDidNotSee(t *testing.T) {
	mc := newTestMachine(t, &fakeBackend{})
	dir := gitWorkspaceSession(t, mc, "s1")
	_ = os.WriteFile(filepath.Join(dir, "a.txt"), []byte("edited\n"), 0o644)
	res := changesFor(t, mc, `{"sessionId":"s1","messageId":"unseen"}`)
	if res["source"] != "uncommitted" || res["scope"] != "workspace" || fileNamed(res, "a.txt") == nil {
		t.Fatalf("res = %v", res)
	}
}

func TestSessionChangesOutsideGitUsesTheEnginesRecord(t *testing.T) {
	mc := newTestMachine(t, &fakeBackend{})
	trackTestSession(t, mc, "s1")
	// fakeBackend has no diff capability: an honest "unsupported".
	_, operr := mc.Handle(context.Background(), "session.changes", json.RawMessage(`{"sessionId":"s1"}`))
	if operr == nil || operr.Code != "unsupported" {
		t.Fatalf("operr = %+v, want unsupported", operr)
	}
}

func TestHelloAdvertisesSessionChanges(t *testing.T) {
	h := buildHello(&fakeBackend{}, policy.Default())
	if !h.Machine.Capabilities["sessionChanges"] {
		t.Errorf("capabilities = %v", h.Machine.Capabilities)
	}
}
