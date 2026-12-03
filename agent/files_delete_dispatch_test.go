package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/policy"
)

func deleteArgs(wsID, path string, base *string) json.RawMessage {
	body, _ := json.Marshal(map[string]any{"workspaceId": wsID, "path": path, "baseRevision": base})
	return body
}

func allowedWrites() policy.Policy {
	pol := policy.Default()
	pol.FileWrite = policy.FileWriteAllowed
	return pol
}

func TestFilesDeleteRemovesTheFileAgainstItsRevisionAndAudits(t *testing.T) {
	mc, wsID, dir, auditPath := writeMachine(t, allowedWrites())
	base := revisionOf(t, mc, wsID, "main.go")
	if _, operr := mc.Handle(context.Background(), "files.delete", deleteArgs(wsID, "main.go", &base)); operr != nil {
		t.Fatalf("files.delete: %+v", operr)
	}
	if _, err := os.Stat(filepath.Join(dir, "main.go")); !os.IsNotExist(err) {
		t.Errorf("main.go still there: %v", err)
	}
	log, _ := os.ReadFile(auditPath)
	if !strings.Contains(string(log), `"action":"files.delete"`) || !strings.Contains(string(log), `"outcome":"ok"`) {
		t.Errorf("audit = %s", log)
	}
}

func TestFilesDeleteIsRefusedWithoutFileWriteOrFiles(t *testing.T) {
	mc, wsID, dir, auditPath := writeMachine(t, policy.Default()) // fileWrite denied by default
	base := revisionOf(t, mc, wsID, "main.go")
	_, operr := mc.Handle(context.Background(), "files.delete", deleteArgs(wsID, "main.go", &base))
	if operr == nil || operr.Code != "forbidden" || !strings.Contains(operr.Message, "allow-file-write") {
		t.Fatalf("operr = %+v", operr)
	}
	if _, err := os.Stat(filepath.Join(dir, "main.go")); err != nil {
		t.Errorf("main.go was deleted: %v", err)
	}
	if log, _ := os.ReadFile(auditPath); !strings.Contains(string(log), `"op":"files.delete"`) {
		t.Errorf("audit = %s, want the refusal", log)
	}
	pol := allowedWrites()
	pol.Files = policy.FilesOff
	mc, wsID, _, _ = writeMachine(t, pol)
	if _, operr := mc.Handle(context.Background(), "files.delete", deleteArgs(wsID, "main.go", nil)); operr == nil || !strings.Contains(operr.Message, "--no-files") {
		t.Errorf("files off = %+v", operr)
	}
}

func TestFilesDeleteConflictDeniedOutsideAndDirectory(t *testing.T) {
	mc, wsID, dir, _ := writeMachine(t, allowedWrites())
	ctx := context.Background()
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}

	stale := "0:0:0:0"
	if _, operr := mc.Handle(ctx, "files.delete", deleteArgs(wsID, "main.go", &stale)); operr == nil || operr.Code != "conflict" {
		t.Errorf("stale revision = %+v, want conflict", operr)
	}
	if _, err := os.Stat(filepath.Join(dir, "main.go")); err != nil {
		t.Errorf("a conflict deleted the file: %v", err)
	}
	if _, operr := mc.Handle(ctx, "files.delete", deleteArgs(wsID, "main.go", nil)); operr == nil || operr.Code != "invalid" {
		t.Errorf("no baseRevision = %+v, want invalid", operr)
	}
	if _, operr := mc.Handle(ctx, "files.delete", deleteArgs(wsID, "gone.txt", &stale)); operr == nil || operr.Code != "conflict" {
		t.Errorf("missing file = %+v, want conflict", operr)
	}
	// A deny-listed file, outside paths, .git and a folder are refused whatever the revision.
	for path, want := range map[string]string{"id_rsa": "forbidden", "../escape.txt": "invalid", "/etc/passwd": "invalid", ".git/config": "forbidden", "sub": "invalid", ".": "invalid"} {
		if _, operr := mc.Handle(ctx, "files.delete", deleteArgs(wsID, path, &stale)); operr == nil || operr.Code != want {
			t.Errorf("%q = %+v, want %s", path, operr, want)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "id_rsa")); err != nil {
		t.Errorf("id_rsa was deleted: %v", err)
	}
}

func TestFilesDeleteNeverFollowsASymlink(t *testing.T) {
	mc, wsID, dir, _ := writeMachine(t, allowedWrites())
	outside := filepath.Join(t.TempDir(), "victim.txt")
	_ = os.WriteFile(outside, []byte("keep"), 0o644)
	if err := os.Symlink(outside, filepath.Join(dir, "link.txt")); err != nil {
		t.Skip("no symlinks here")
	}
	stale := "x"
	if _, operr := mc.Handle(context.Background(), "files.delete", deleteArgs(wsID, "link.txt", &stale)); operr == nil {
		t.Fatal("a symlink was accepted")
	}
	if _, err := os.Stat(outside); err != nil {
		t.Errorf("the link's target was deleted: %v", err)
	}
}
