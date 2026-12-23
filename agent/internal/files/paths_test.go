package files

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// linked is a workspace with a .git folder, a folder holding a denied file, a
// plain folder, and links inside the root to each.
func linked(t *testing.T) (*Service, string) {
	t.Helper()
	root := t.TempDir()
	write(t, root, ".git/hooks/sample", "#!/bin/sh\n")
	write(t, root, ".git/config", "[core]\n")
	write(t, root, "vault/.aws/credentials", "secret\n")
	write(t, root, "vault/notes.txt", "plain\n")
	write(t, root, "src/main.go", "package main\n")
	for name, target := range map[string]string{
		"g": ".git", "h": "g/hooks", "a": "vault/.aws", "s": "src", "up": "src/../src", "v": "vault",
	} {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	return New([]string{"*.key", ".aws/credentials"}), root
}

func wantForbidden(t *testing.T, what string, err error) {
	t.Helper()
	if !errors.Is(err, ErrForbidden) {
		t.Errorf("%s = %v, want forbidden", what, err)
	}
}

func absent(t *testing.T, root, rel string) {
	t.Helper()
	if _, err := os.Lstat(filepath.Join(root, rel)); !os.IsNotExist(err) {
		t.Errorf("%s must not exist (%v)", rel, err)
	}
}

func TestWriteAndDeleteJudgeTheFolderALinkLeadsTo(t *testing.T) {
	s, root := linked(t)
	for _, rel := range []string{"g/new", "g/hooks/x", "h/x", "a/credentials"} {
		_, err := s.Write(root, rel, []byte("x"), nil)
		wantForbidden(t, "write "+rel, err)
	}
	absent(t, root, ".git/new")
	absent(t, root, ".git/hooks/x")

	for _, rel := range []string{"g/config", "a/credentials"} {
		rev := "any"
		wantForbidden(t, "delete "+rel, s.Delete(root, rel, &rev))
	}
	// A link to an ordinary folder still works.
	for _, rel := range []string{"s/one", "up/two"} {
		if _, err := s.Write(root, rel, []byte("x"), nil); err != nil {
			t.Errorf("write %s: %v", rel, err)
		}
	}
}

func TestUploadJudgesTheFolderALinkLeadsTo(t *testing.T) {
	s, root := linked(t)
	for _, c := range []struct{ dir, rel string }{
		{"g/hooks", "x"}, {"g/hooks", "deeper/x"}, {"v/.aws", "credentials"},
	} {
		_, err := s.UploadBegin(root, c.dir, c.rel, 1, true, true)
		wantForbidden(t, "upload "+c.dir+"/"+c.rel, err)
	}
	absent(t, root, ".git/hooks/deeper")
	write(t, root, "src/pkg/a.go", "a\n")
	if _, err := uploadAll(t, s, root, "s/pkg", "sub/ok.txt", []byte("ok"), 2, false, true); err != nil {
		t.Errorf("upload through a plain link: %v", err)
	}
}

func TestUploadCommitChecksTheFolderAgain(t *testing.T) {
	s, root := linked(t)
	write(t, root, "src/pkg/a.go", "a\n")
	write(t, root, ".git/pkg/keep", "k\n")
	id, err := s.UploadBegin(root, "s/pkg", "x", 1, false, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.UploadChunk(id, 0, b64([]byte("x"))); err != nil {
		t.Fatal(err)
	}
	// The link now leads elsewhere.
	if err := os.Remove(filepath.Join(root, "s")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".git", filepath.Join(root, "s")); err != nil {
		t.Fatal(err)
	}
	_, err = s.UploadCommit(id)
	wantForbidden(t, "commit", err)
	absent(t, root, ".git/pkg/x")
	absent(t, root, "src/pkg/x")
}

func TestListStatZipMkdirAndMoveJudgeTheFolderALinkLeadsTo(t *testing.T) {
	ctx := context.Background()
	s, root := linked(t)
	for _, rel := range []string{"g", "g/hooks", "h"} {
		_, err := s.List(ctx, root, rel, false)
		wantForbidden(t, "list "+rel, err)
		_, err = s.ZipBegin(root, rel+"/.")
		if rel != "g/hooks" { // a link itself is not zipped
			if err == nil {
				t.Errorf("zip %s must fail", rel)
			}
		} else {
			wantForbidden(t, "zip "+rel, err)
		}
	}
	_, err := s.Stat(root, "g/config")
	wantForbidden(t, "stat", err)
	l, err := s.List(ctx, root, "a", false)
	if err != nil || len(l.Entries) != 1 || !l.Entries[0].Redacted {
		t.Errorf("list of a linked folder = %+v %v, want the denied file marked", l, err)
	}
	e, err := s.Stat(root, "a/credentials")
	if err != nil || !e.Redacted {
		t.Errorf("stat of a denied file through a link = %+v %v", e, err)
	}

	wantForbidden(t, "mkdir", s.Mkdir(root, "h/made"))
	absent(t, root, ".git/hooks/made")
	wantForbidden(t, "move into", s.Move(root, "src/main.go", "h/main.go"))
	wantForbidden(t, "move out", s.Move(root, "g/config", "config"))
	wantForbidden(t, "move denied", s.Move(root, "a/credentials", "plain.txt"))
	if err := s.Mkdir(root, "s/made"); err != nil {
		t.Errorf("mkdir through a plain link: %v", err)
	}
	if err := s.Move(root, "s/main.go", "s/made/main.go"); err != nil {
		t.Errorf("move through a plain link: %v", err)
	}
}

func TestReadsJudgeEveryFolderALinkPassesThrough(t *testing.T) {
	s, root := linked(t)
	write(t, root, "old.key/readme", "x\n")
	if err := os.Symlink("old.key/readme", filepath.Join(root, "r.txt")); err != nil {
		t.Fatal(err)
	}
	_, err := s.Read(root, "r.txt", 0, 0, "")
	wantForbidden(t, "read", err)
	_, err = s.ReadBytes(root, "r.txt", 0, 0)
	wantForbidden(t, "download", err)
	_, err = s.Present(root, "r.txt")
	wantForbidden(t, "present", err)
	_, _, err = s.ReadForPush(root, "r.txt")
	wantForbidden(t, "push", err)
}

// A tracked file whose folder has since become a link is neither found nor read.
func TestSearchFollowsNoLinkedFolder(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	git(t, root, "init", "-q")
	write(t, root, "d/config", "tracked\n")
	git(t, root, "add", ".")
	if err := os.RemoveAll(filepath.Join(root, "d")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".git", filepath.Join(root, "d")); err != nil {
		t.Fatal(err)
	}
	s := New(nil)
	res, err := s.Grep(ctx, root, GrepOptions{Pattern: "core"})
	if err != nil || len(res.Matches) != 0 {
		t.Errorf("grep = %+v %v, want nothing", res.Matches, err)
	}
	found, err := s.Find(ctx, root, "config", 0)
	if err != nil || len(found.Paths) != 0 {
		t.Errorf("find = %v %v, want nothing", found.Paths, err)
	}
}

// The zip of a folder reached through a link names its files under the folder asked for.
func TestZipOfAFolderBehindALink(t *testing.T) {
	s, root := linked(t)
	write(t, root, "src/pkg/a.go", "a\n")
	info, err := s.ZipBegin(root, "s/pkg")
	if err != nil {
		t.Fatal(err)
	}
	var all bytes.Buffer
	for {
		c, err := s.ZipRead(info.ID, 0)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := base64.StdEncoding.DecodeString(c.Content)
		all.Write(b)
		if c.EOF {
			break
		}
	}
	z, err := zip.NewReader(bytes.NewReader(all.Bytes()), int64(all.Len()))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, f := range z.File {
		got = append(got, f.Name)
	}
	if strings.Join(got, " ") != "pkg/a.go" {
		t.Errorf("zip holds %v", got)
	}
}

// Another name for the very .git beside it is .git too.
func TestAnotherNameForGitIsGit(t *testing.T) {
	root := t.TempDir()
	write(t, root, "wt/.git", "gitdir: elsewhere\n")
	if err := os.Link(filepath.Join(root, "wt/.git"), filepath.Join(root, "wt/alias")); err != nil {
		t.Skipf("no hard links: %v", err)
	}
	s := New(nil)
	_, err := s.Read(root, "wt/alias", 0, 0, "")
	wantForbidden(t, "read", err)
	rev := "any"
	wantForbidden(t, "delete", s.Delete(root, "wt/alias", &rev))
	wantForbidden(t, "move", s.Move(root, "wt/alias", "wt/other"))
}
