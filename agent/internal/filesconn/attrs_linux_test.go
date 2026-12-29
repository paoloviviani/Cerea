package filesconn

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"golang.org/x/sys/unix"
)

func TestAChangedFileKeepsItsAttributes(t *testing.T) {
	dir := home(t)
	path := filepath.Join(dir, "a.txt")
	write(t, path, "old")
	if err := unix.Setxattr(path, "user.tag", []byte("red"), 0); err != nil {
		if errors.Is(err, unix.ENOTSUP) {
			t.Skip("no extended attributes here")
		}
		t.Fatal(err)
	}
	r := &rig{t: t, roots: []Root{{Path: dir, Write: true, Kind: KindFolder}}}
	cs, err := New(Options{Source: func() []Root { return r.roots }, UndoDir: t.TempDir()}).Connect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	r.cs = cs
	check := func(step string) {
		t.Helper()
		buf := make([]byte, 16)
		n, err := unix.Getxattr(path, "user.tag", buf)
		if err != nil || string(buf[:n]) != "red" {
			t.Fatalf("after %s the attribute is %q, %v", step, buf[:max(n, 0)], err)
		}
	}
	r.ok("write_file", map[string]any{"path": path, "content": "new", "overwrite": true})
	check("write_file")
	res, err := cs.CallTool(context.Background(), &mcp.CallToolParams{Name: "edit_file", Arguments: map[string]any{"path": path, "old": "new", "new": "newer"}})
	if err != nil || res.IsError {
		t.Fatalf("edit_file: %v %+v", err, res)
	}
	check("edit_file")
	undo, ok := res.Meta[metaUndo].(map[string]any)
	if !ok {
		t.Fatalf("no undo: %v", res.Meta)
	}
	r.ok("undo_change", map[string]any{"id": undo["id"]})
	check("undo_change")
}
