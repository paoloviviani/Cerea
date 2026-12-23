package files

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A deny pattern may name a folder, so a rename above a denied file is refused.
func TestMoveKeepsDeniedFilesWhereTheyAre(t *testing.T) {
	root := t.TempDir()
	write(t, root, "home/.aws/credentials", "secret\n")
	write(t, root, "keys/deep/server.key", "k\n")
	write(t, root, "plain/sub/a", "a\n")
	write(t, root, "repo/.git/refs/heads/x.key", "0\n")
	s := New([]string{"*.key", ".aws/credentials"})

	for _, c := range [][2]string{
		{"home/.aws", "open"}, {"home", "moved"}, {"keys", "other"}, {"keys/deep", "deep"},
	} {
		wantForbidden(t, "move "+c[0], s.Move(root, c[0], c[1]))
		absent(t, root, c[1])
	}
	for _, c := range [][2]string{{"plain", "plainer"}, {"repo", "repo2"}} {
		if err := s.Move(root, c[0], c[1]); err != nil {
			t.Errorf("move %s: %v", c[0], err)
		}
	}
}

// A folder that cannot be checked all the way down stays, and the answer says why.
func TestMoveSaysAFolderCouldNotBeRead(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads every folder")
	}
	root := t.TempDir()
	write(t, root, "top/sub/a", "a\n")
	write(t, root, "shut/a", "a\n")
	for _, dir := range []string{"top/sub", "shut"} {
		p := filepath.Join(root, dir)
		if err := os.Chmod(p, 0); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(p, 0o755) })
	}
	s := New([]string{"*.key"})
	for from, want := range map[string]string{"top": "a subfolder could not be read", "shut": "the folder could not be read"} {
		err := s.Move(root, from, from+"2")
		wantForbidden(t, "move "+from, err)
		if err == nil || !strings.Contains(err.Error(), want) || strings.Contains(err.Error(), "openat") {
			t.Errorf("move %s = %v, want %q", from, err, want)
		}
		absent(t, root, from+"2")
	}
}
