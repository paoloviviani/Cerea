package files

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

// tagged writes a file carrying a user attribute, and skips where the
// filesystem has none.
func tagged(t *testing.T, path string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := unix.Setxattr(path, "user.tag", []byte("red"), 0); err != nil {
		if errors.Is(err, unix.ENOTSUP) {
			t.Skip("no extended attributes here")
		}
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func checkTag(t *testing.T, path string, mode os.FileMode) {
	t.Helper()
	buf := make([]byte, 16)
	n, err := unix.Getxattr(path, "user.tag", buf)
	if err != nil || string(buf[:n]) != "red" {
		t.Fatalf("the attribute is %q, %v", buf[:max(n, 0)], err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != mode {
		t.Fatalf("mode %v, %v", info.Mode(), err)
	}
}

func TestAReplacedFileKeepsItsAttributes(t *testing.T) {
	// A read-only file takes no new attribute once it has its mode.
	for _, mode := range []os.FileMode{0o640, 0o444} {
		root := t.TempDir()
		path := filepath.Join(root, "a.txt")
		tagged(t, path, mode)
		s := New(nil)
		st, err := s.Stat(root, "a.txt")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Write(root, "a.txt", []byte("new"), &st.Revision); err != nil {
			t.Fatal(err)
		}
		checkTag(t, path, mode)

		id, err := s.UploadBegin(root, ".", "a.txt", 3, true, false)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.UploadChunk(id, 0, base64.StdEncoding.EncodeToString([]byte("up!"))); err != nil {
			t.Fatal(err)
		}
		if _, err := s.UploadCommit(id); err != nil {
			t.Fatal(err)
		}
		checkTag(t, path, mode)
		if got, _ := os.ReadFile(path); string(got) != "up!" {
			t.Fatalf("content %q", got)
		}
	}
}
