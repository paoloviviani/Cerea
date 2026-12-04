package files

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestReadsRefuseASymlinkToADeniedFile(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "id_rsa"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "ok.txt"), []byte("fine"), 0o600); err != nil {
		t.Fatal(err)
	}
	for link, target := range map[string]string{"notes.txt": "id_rsa", "fine.txt": "ok.txt"} {
		if err := os.Symlink(target, filepath.Join(root, link)); err != nil {
			t.Fatal(err)
		}
	}
	s := New([]string{"id_rsa*"})
	if _, err := s.Read(root, "notes.txt", 0, 0, ""); !errors.Is(err, ErrForbidden) {
		t.Errorf("Read through a link to a denied file: %v", err)
	}
	if _, err := s.ReadBytes(root, "notes.txt", 0, 0); !errors.Is(err, ErrForbidden) {
		t.Errorf("ReadBytes through a link to a denied file: %v", err)
	}
	if _, err := s.Present(root, "notes.txt"); !errors.Is(err, ErrForbidden) {
		t.Errorf("Present through a link to a denied file: %v", err)
	}
	if _, err := s.Read(root, "fine.txt", 0, 0, ""); err != nil {
		t.Errorf("a link to a plain file reads: %v", err)
	}
	p, err := s.Present(root, "fine.txt")
	if err != nil || p.Size != 4 || p.Revision == "" {
		t.Errorf("Present a plain link: %+v %v", p, err)
	}
}
