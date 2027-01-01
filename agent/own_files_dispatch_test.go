package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"galopin/internal/files"
	"galopin/internal/policy"
)

// ownWorkspace is a machine whose workspace holds galopin's state folder, with
// "alias" a symlink to that folder inside the workspace.
func ownWorkspace(t *testing.T, f *fakeTransferCerea) (*machine, string, string, string) {
	t.Helper()
	mc, wsID, dir, audit := transferMachine(t, policy.Default(), f)
	state := filepath.Join(dir, "state")
	if err := os.Mkdir(state, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(state, "policy.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink("state", filepath.Join(dir, "alias")); err != nil {
			t.Fatal(err)
		}
	}
	mc.ownPaths = ownPaths(state, filepath.Join(state, "credentials.json"), filepath.Join(state, "mcp.json"))
	return mc, wsID, dir, audit
}

// ownRevision is a file's revision as the computer has it: files.stat refuses galopin's own.
func ownRevision(t *testing.T, dir, rel string) string {
	t.Helper()
	e, err := files.New(nil).Stat(dir, rel)
	if err != nil {
		t.Fatal(err)
	}
	return e.Revision
}

// ownSpellings are the ways the tests name the state folder.
func ownSpellings(dir string) []string {
	out := []string{"state"}
	if runtime.GOOS != "windows" {
		out = append(out, "alias")
	}
	// A disk that ignores letter case has a second name for it.
	if _, err := os.Stat(filepath.Join(dir, "STATE")); err == nil {
		out = append(out, "STATE")
	}
	return out
}

func wantForbidden(t *testing.T, mc *machine, op string, args json.RawMessage) {
	t.Helper()
	if _, operr := mc.Handle(context.Background(), op, args); operr == nil || operr.Code != "forbidden" {
		t.Errorf("%s %s = %+v, want forbidden", op, args, operr)
	}
}

func wantAudit(t *testing.T, path, action string) {
	t.Helper()
	log, _ := os.ReadFile(path)
	for _, line := range strings.Split(string(log), "\n") {
		if strings.Contains(line, `"action":"`+action+`"`) && strings.Contains(line, `"outcome":"forbidden"`) {
			return
		}
	}
	t.Errorf("audit = %s, want a refused %s", log, action)
}

func assertAbsent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("%s was made", path)
	}
}

func uploadArgs(wsID, dir, path string) map[string]any {
	return map[string]any{"workspaceId": wsID, "dir": dir, "path": path, "size": 1, "mkdirs": true, "overwrite": true}
}

func TestFilesWriteRefusesGalopinsOwnFiles(t *testing.T) {
	mc, wsID, dir, audit := ownWorkspace(t, newFakeTransferCerea(t))
	base := ownRevision(t, dir, "state/policy.json")
	for _, name := range ownSpellings(dir) {
		wantForbidden(t, mc, "files.write", writeArgs(wsID, name+"/policy.json", "x", &base))
		wantForbidden(t, mc, "files.write", writeArgs(wsID, name+"/new.json", "x", nil))
	}
	wantAudit(t, audit, "files.write")
	assertAbsent(t, filepath.Join(dir, "state", "new.json"))
	if got, _ := os.ReadFile(filepath.Join(dir, "state", "policy.json")); string(got) != "{}" {
		t.Errorf("policy.json = %q", got)
	}
	if _, operr := mc.Handle(context.Background(), "files.write", writeArgs(wsID, "state.txt", "x", nil)); operr != nil {
		t.Errorf("a file beside the folder = %+v", operr)
	}
}

func TestFilesDeleteRefusesGalopinsOwnFiles(t *testing.T) {
	mc, wsID, dir, audit := ownWorkspace(t, newFakeTransferCerea(t))
	base := ownRevision(t, dir, "state/policy.json")
	for _, name := range ownSpellings(dir) {
		wantForbidden(t, mc, "files.delete", deleteArgs(wsID, name+"/policy.json", &base))
	}
	wantAudit(t, audit, "files.delete")
	if _, err := os.Stat(filepath.Join(dir, "state", "policy.json")); err != nil {
		t.Error(err)
	}
	beside := revisionOf(t, mc, wsID, "main.go")
	if _, operr := mc.Handle(context.Background(), "files.delete", deleteArgs(wsID, "main.go", &beside)); operr != nil {
		t.Errorf("a file beside the folder = %+v", operr)
	}
}

func TestFilesUploadRefusesGalopinsOwnFiles(t *testing.T) {
	mc, wsID, dir, audit := ownWorkspace(t, newFakeTransferCerea(t))
	raw := func(m map[string]any) json.RawMessage { b, _ := json.Marshal(m); return b }
	for _, name := range ownSpellings(dir) {
		wantForbidden(t, mc, "files.upload.begin", raw(uploadArgs(wsID, name, "policy.json")))
		wantForbidden(t, mc, "files.upload.begin", raw(uploadArgs(wsID, ".", name+"/deep/a.txt")))
	}
	wantAudit(t, audit, "files.upload")
	assertAbsent(t, filepath.Join(dir, "state", "deep"))

	// A folder of galopin's that is not there yet is not made either.
	mc.ownPaths = append(mc.ownPaths, filepath.Join(dir, "later"))
	wantForbidden(t, mc, "files.upload.begin", raw(uploadArgs(wsID, ".", "later/a.txt")))
	assertAbsent(t, filepath.Join(dir, "later"))

	upload := func(path string) map[string]any {
		res, operr := callOp(t, mc, "files.upload.begin", uploadArgs(wsID, ".", path))
		if operr != nil {
			t.Fatalf("begin %s: %+v", path, operr)
		}
		id := res.(map[string]any)["uploadId"]
		if _, operr := callOp(t, mc, "files.upload.chunk", map[string]any{"uploadId": id, "offset": 0, "content": base64.StdEncoding.EncodeToString([]byte("x"))}); operr != nil {
			t.Fatalf("chunk: %+v", operr)
		}
		return map[string]any{"uploadId": id}
	}
	if _, operr := callOp(t, mc, "files.upload.commit", upload("state.txt")); operr != nil {
		t.Errorf("a file beside the folder = %+v", operr)
	}
	// The commit asks again.
	pending := upload("moved/a.txt")
	mc.ownPaths = append(mc.ownPaths, filepath.Join(dir, "moved"))
	wantForbidden(t, mc, "files.upload.commit", raw(pending))
	assertAbsent(t, filepath.Join(dir, "moved", "a.txt"))
	if n := mc.files.OpenUploads(); n != 0 {
		t.Errorf("open uploads = %d", n)
	}
}

func TestFilesPullRefusesGalopinsOwnFiles(t *testing.T) {
	f := newFakeTransferCerea(t)
	f.blob = []byte("x")
	mc, wsID, dir, audit := ownWorkspace(t, f)
	for _, name := range ownSpellings(dir) {
		wantForbidden(t, mc, "files.pull", pullArgs(wsID, name+"/new.json", f.ticket, sumHex(f.blob), 1, nil))
	}
	wantAudit(t, audit, "files.pull")
	assertAbsent(t, filepath.Join(dir, "state", "new.json"))
	if f.gets != 0 {
		t.Errorf("downloaded %d times", f.gets)
	}
	if _, operr := mc.Handle(context.Background(), "files.pull", pullArgs(wsID, "state.txt", f.ticket, sumHex(f.blob), 1, nil)); operr != nil {
		t.Errorf("a file beside the folder = %+v", operr)
	}
}
