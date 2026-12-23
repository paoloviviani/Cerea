package files

import (
	"io"
	"os"
	"path/filepath"
	"testing"
)

func opener(t *testing.T, root string) *plainOpener {
	t.Helper()
	r, err := openRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	o := New([]string{"*.key"}).plainOpener(r)
	t.Cleanup(func() { o.close(); r.Close() })
	return o
}

func opened(t *testing.T, o *plainOpener, rel string) (string, error) {
	t.Helper()
	f, _, err := o.open(rel)
	if err != nil {
		return "", err
	}
	defer f.Close()
	b, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	return string(b), nil
}

func move(t *testing.T, root, from, to string) {
	t.Helper()
	if err := os.Rename(filepath.Join(root, from), filepath.Join(root, to)); err != nil {
		t.Fatal(err)
	}
}

func TestSearchKeepsAFolderOpenBetweenItsFiles(t *testing.T) {
	root := t.TempDir()
	write(t, root, "a/b/one", "1")
	write(t, root, "a/b/two", "2")
	write(t, root, "a/c/three", "3")
	o := opener(t, root)
	if _, err := opened(t, o, "a/b/one"); err != nil {
		t.Fatal(err)
	}
	a, b := o.chain[0].dir, o.chain[1].dir
	if got, err := opened(t, o, "a/b/two"); err != nil || got != "2" || o.chain[1].dir != b {
		t.Errorf("second file = %q %v, want the same folder handle", got, err)
	}
	if got, err := opened(t, o, "a/c/three"); err != nil || got != "3" || o.chain[0].dir != a {
		t.Errorf("sibling folder = %q %v", got, err)
	}
	if _, err := b.Stat("."); err == nil {
		t.Error("the folder left behind is still open")
	}
	o.close()
	if _, err := a.Stat("."); err == nil {
		t.Error("close left a folder open")
	}
}

// What changes on the way to a kept folder is seen at the next file.
func TestSearchChecksAKeptFolderAgain(t *testing.T) {
	for _, c := range []struct{ name, from, to, target string }{
		{"folder into .git", "a/b", ".git/b", "../.git/b"},
		{"folder above into .git", "a", ".git/a", ".git/a"},
		{"folder above renamed", "a", "z", "z"},
		{"folder renamed", "a/b", "a/z", "z"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			write(t, root, ".git/config", "x")
			write(t, root, "a/b/one", "1")
			write(t, root, "a/b/two", "2")
			o := opener(t, root)
			if _, err := opened(t, o, "a/b/one"); err != nil {
				t.Fatal(err)
			}
			move(t, root, c.from, c.to)
			if err := os.Symlink(c.target, filepath.Join(root, c.from)); err != nil {
				t.Fatal(err)
			}
			if got, err := opened(t, o, "a/b/two"); err == nil {
				t.Errorf("read %q through a link", got)
			}
		})
	}
}

func TestSearchReadsTheFolderThatIsThereNow(t *testing.T) {
	root := t.TempDir()
	write(t, root, "a/one", "old")
	write(t, root, "a/two", "old")
	o := opener(t, root)
	if _, err := opened(t, o, "a/one"); err != nil {
		t.Fatal(err)
	}
	move(t, root, "a", "moved")
	write(t, root, "a/two", "new")
	if got, err := opened(t, o, "a/two"); err != nil || got != "new" {
		t.Errorf("after the folder was replaced = %q %v", got, err)
	}
}
