package files

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"strings"
	"testing"

	"galopin/internal/foldname"
)

// Many disks ignore case, so .git and the deny list do too, on every system.
func TestGitAndDenyNamesAreMatchedInAnyCase(t *testing.T) {
	root := t.TempDir()
	write(t, root, ".GIT/config", "[core]\n")
	write(t, root, "sub/.Git/config", "[core]\n")
	write(t, root, "Server.KEY", "k\n")
	write(t, root, ".AWS/Credentials", "secret\n")
	write(t, root, ".gitignore", "x\n")
	write(t, root, ".github/ci.yml", "on: push\n")
	s := New([]string{"*.key", ".aws/credentials"})

	// files.read calls .git "not a readable file", in any case.
	for _, p := range []string{".GIT/config", "sub/.Git/config"} {
		if _, err := s.Read(root, p, 0, 0, ""); !errors.Is(err, ErrInvalid) {
			t.Errorf("read %s = %v", p, err)
		}
	}
	for _, p := range []string{"Server.KEY", ".AWS/Credentials"} {
		_, err := s.Read(root, p, 0, 0, "")
		wantForbidden(t, "read "+p, err)
	}
	_, err := s.Write(root, ".Git/new", []byte("x"), nil)
	wantForbidden(t, "write .Git/new", err)
	_, err = s.List(context.Background(), root, ".GIT", false)
	wantForbidden(t, "list .GIT", err)

	for _, p := range []string{".gitignore", ".github/ci.yml"} {
		if _, err := s.Read(root, p, 0, 0, ""); err != nil {
			t.Errorf("read %s: %v", p, err)
		}
	}
}

func TestAnExemptionIsMatchedInAnyCase(t *testing.T) {
	deny := []string{".env.*", "!.env.example"}
	if MatchDeny(deny, ".ENV.EXAMPLE") || !MatchDeny(deny, ".ENV.local") {
		t.Fatal("the exemption and the pattern must both ignore case")
	}
}

func TestListingAndZipLeaveOutGitInAnyCase(t *testing.T) {
	root := t.TempDir()
	write(t, root, "d/.GIT/config", "[core]\n")
	write(t, root, "d/plain", "p\n")
	s := New(nil)

	res, err := s.List(context.Background(), root, "d", false)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Entries) != 1 || res.Entries[0].Name != "plain" {
		t.Errorf("list = %+v", res.Entries)
	}

	found, err := s.Find(context.Background(), root, "config", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(found.Paths) != 0 {
		t.Errorf("find = %+v", found.Paths)
	}

	info, err := s.ZipBegin(root, "d")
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
	for _, f := range z.File {
		if strings.Contains(strings.ToLower(f.Name), ".git/") {
			t.Errorf("zip holds %s", f.Name)
		}
	}
}

// Some disks fold more than lower case does, and skip invisible characters.
func TestNamesAreFoldedAsDisksFoldThem(t *testing.T) {
	deny := []string{"secrets.y*ml", "id_rsa*", "*.key", "[a-c].pem", "!ok.key"}
	for _, name := range []string{"ſecrets.yml", "id_rſa", "server.\u212Aey", "id_\u200crsa", "x.k\ufeffey", "B.PEM", "a.pe\u00adm", "x.key\ufe0f"} {
		if !MatchDeny(deny, name) {
			t.Errorf("%q is not matched", name)
		}
	}
	for _, name := range []string{"o\u200ck.key", "OK.KEY", "d.pem", "secrets.txt"} {
		if MatchDeny(deny, name) {
			t.Errorf("%q is matched", name)
		}
	}
	for _, name := range []string{".g\u200cit", ".GI\ufeffT", "\u200d.git"} {
		if !foldname.IsGitDir(name) {
			t.Errorf("%q is not taken for .git", name)
		}
	}
	for _, name := range []string{".gits", ".g it", "git"} {
		if foldname.IsGitDir(name) {
			t.Errorf("%q is taken for .git", name)
		}
	}
}
