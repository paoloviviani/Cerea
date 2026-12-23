package files

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// copyRepo is a byte copy of a work tree, so that GitStage and plain git can
// start from the same state.
func copyRepo(t *testing.T, root string) string {
	t.Helper()
	dst := filepath.Join(t.TempDir(), "copy")
	if out, err := exec.Command("cp", "-a", root, dst).CombinedOutput(); err != nil {
		t.Skipf("cp -a: %v (%s)", err, out)
	}
	return dst
}

func index(t *testing.T, root string) string {
	t.Helper()
	out, err := exec.Command("git", "-C", root, "ls-files", "-s").Output()
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

// sameAsPlainAdd stages folder both ways and compares the index and whether
// the call failed.
func sameAsPlainAdd(t *testing.T, s *Service, root, folder string) {
	t.Helper()
	plain := copyRepo(t, root)
	_, perr := exec.Command("git", "-C", plain, "add", "-A", "--", folder).CombinedOutput()
	err := s.GitStage(context.Background(), root, []string{folder})
	if (err == nil) != (perr == nil) {
		t.Errorf("stage %s = %v, plain git add = %v", folder, err, perr)
	}
	if got, want := index(t, root), index(t, plain); got != want {
		t.Errorf("index after stage %s:\n%s\nplain git add:\n%s", folder, got, want)
	}
}

func commitAll(t *testing.T, root string) {
	t.Helper()
	git(t, root, "add", "-A")
	git(t, root, "commit", "-q", "-m", "more")
}

func TestStageFolderIsWhatPlainAddDoes(t *testing.T) {
	s, root := gitRepo(t)
	sub := t.TempDir()
	git(t, sub, "init", "-q")
	write(t, sub, "f", "1\n")
	commitAll(t, sub)
	git(t, root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "d/sub")
	write(t, root, ".gitignore", "*.log\n")
	write(t, root, "d/gone", "g\n")
	write(t, root, "d/old-name", "a long enough line to be seen as a rename\n")
	write(t, root, "d/kept.log", "tracked though ignored\n")
	git(t, root, "add", "-f", "d/kept.log")
	commitAll(t, root)

	write(t, root, "d/sub/f", "2\n")
	commitAll(t, filepath.Join(root, "d/sub"))
	write(t, root, "d/nested/f", "f\n")
	git(t, filepath.Join(root, "d/nested"), "init", "-q")
	commitAll(t, filepath.Join(root, "d/nested"))
	write(t, root, "d/kept.log", "changed\n")
	write(t, root, "d/noise.log", "ignored\n")
	write(t, root, "d/ignored-secret.log.key", "k\n")
	write(t, root, ".git/info/exclude", "*.key\n")
	for _, err := range []error{
		os.Remove(filepath.Join(root, "d/gone")),
		os.Rename(filepath.Join(root, "d/old-name"), filepath.Join(root, "d/new-name")),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	sameAsPlainAdd(t, s, root, "d")
}

// A denied file that git add would leave alone does not stop its folder.
func TestStageAllowsAnUnchangedDeniedFile(t *testing.T) {
	_, root := gitRepo(t)
	s := New([]string{".npmrc"})
	write(t, root, "web/.npmrc", "registry=x\n")
	write(t, root, "web/a", "a\n")
	commitAll(t, root)
	write(t, root, "web/a", "b\n")
	sameAsPlainAdd(t, s, root, "web")

	// The same once a change to it is already in the index.
	write(t, root, "web/.npmrc", "registry=y\n")
	git(t, root, "add", "web/.npmrc")
	write(t, root, "web/a", "c\n")
	sameAsPlainAdd(t, s, root, "web")

	write(t, root, "web/.npmrc", "registry=z\n")
	wantForbidden(t, "stage a changed one", s.GitStage(context.Background(), root, []string{"web"}))
}

func TestStageFolderInASparseCheckout(t *testing.T) {
	for _, outside := range []bool{false, true} {
		s, root := gitRepo(t)
		write(t, root, "d/in/a", "1\n")
		write(t, root, "d/out/b", "2\n")
		commitAll(t, root)
		git(t, root, "sparse-checkout", "set", "--no-cone", "/d/in/")
		write(t, root, "d/in/a", "changed\n")
		if outside {
			write(t, root, "d/out/new", "n\n")
		}
		sameAsPlainAdd(t, s, root, "d")
	}
}

func TestStagingALargeFolderStaysNearPlainGit(t *testing.T) {
	if testing.Short() {
		t.Skip("writes 30000 files")
	}
	ctx := context.Background()
	s, root := gitRepo(t)
	for i := 0; i < 30000; i++ {
		write(t, root, "big/f"+strconv.Itoa(i), strconv.Itoa(i))
	}
	commitAll(t, root)
	write(t, root, "big/f7", "changed\n")

	start := time.Now()
	git(t, root, "add", "-A", "--", "big")
	plain := time.Since(start)
	git(t, root, "reset", "-q")

	start = time.Now()
	if err := s.GitStage(ctx, root, []string{"big"}); err != nil {
		t.Fatal(err)
	}
	took := time.Since(start)
	if got := staged(t, root); got != "big/f7" {
		t.Fatalf("staged = %q", got)
	}
	start = time.Now()
	if err := s.GitUnstage(ctx, root, []string{"big"}); err != nil {
		t.Fatal(err)
	}
	back := time.Since(start)
	t.Logf("plain add %v, stage %v, unstage %v", plain, took, back)
	if limit := 8*plain + 3*time.Second; took > limit || back > limit {
		t.Errorf("stage %v, unstage %v, over %v (plain add %v)", took, back, limit, plain)
	}
}

// A file name may look like git's own way of naming a stage of the index.
func TestDiffNamesTheIndexEntryExactly(t *testing.T) {
	ctx := context.Background()
	_, root := gitRepo(t)
	s := New([]string{".npmrc"})
	write(t, root, ".npmrc", "registry=x\n")
	commitAll(t, root)
	res, err := s.GitDiff(ctx, root, "0:.npmrc", false)
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("diff 0:.npmrc = %+v, %v; want not found", res, err)
	}
	res, err = s.GitDiff(ctx, root, "0:.npmrc", true)
	if err == nil && (res.Base != "" || res.Current != "") {
		t.Errorf("staged diff 0:.npmrc = %+v", res)
	}

	write(t, root, "0:base", "own\n")
	git(t, root, "add", "0:base")
	res, err = s.GitDiff(ctx, root, "0:base", false)
	if err != nil || res.Base != "own\n" || res.Current != "own\n" {
		t.Errorf("diff 0:base = %+v, %v", res, err)
	}
}
