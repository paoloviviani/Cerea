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

func TestOpenRegularHasPresentsConfinement(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	for p, body := range map[string]string{"ok.pdf": "pdf-bytes", "id_rsa": "k"} {
		if err := os.WriteFile(filepath.Join(root, p), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(outside, "o.pdf"), []byte("o"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".git", "x.pdf"), []byte("g"), 0o600); err != nil {
		t.Fatal(err)
	}
	for link, target := range map[string]string{"in.pdf": "ok.pdf", "out.pdf": filepath.Join(outside, "o.pdf"), "key.pdf": "id_rsa"} {
		if err := os.Symlink(target, filepath.Join(root, link)); err != nil {
			t.Fatal(err)
		}
	}
	s := New([]string{"id_rsa*"})
	f, p, err := s.OpenRegular(root, "in.pdf")
	if err != nil || p.Path != "in.pdf" || p.Size != 9 {
		t.Fatalf("a link inside: %+v %v", p, err)
	}
	b := make([]byte, 20)
	n, _ := f.Read(b)
	f.Close()
	if string(b[:n]) != "pdf-bytes" {
		t.Errorf("read %q", b[:n])
	}
	for rel, want := range map[string]error{
		"out.pdf": ErrForbidden, "key.pdf": ErrForbidden, "id_rsa": ErrForbidden, ".git/x.pdf": ErrInvalid,
		"missing.pdf": ErrNotFound, ".": ErrInvalid, "../x": ErrInvalid,
	} {
		if f, _, err := s.OpenRegular(root, rel); !errors.Is(err, want) {
			if f != nil {
				f.Close()
			}
			t.Errorf("%s: %v, want %v", rel, err, want)
		}
	}
}
