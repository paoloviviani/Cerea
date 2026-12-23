package files

import "testing"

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
