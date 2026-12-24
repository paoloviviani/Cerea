package files

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func gitRepo(t *testing.T) (*Service, string) {
	t.Helper()
	root := t.TempDir()
	git(t, root, "init", "-q", "-b", "main")
	git(t, root, "config", "user.name", "Ada")
	git(t, root, "config", "user.email", "ada@example.test")
	// A big commit starts git's upkeep in the background, which would still be writing
	// when the test's folder is removed.
	git(t, root, "config", "gc.auto", "0")
	git(t, root, "config", "maintenance.auto", "false")
	write(t, root, "base", "x\n")
	git(t, root, "add", ".")
	git(t, root, "commit", "-q", "-m", "first")
	return New([]string{"*.key"}), root
}

func staged(t *testing.T, root string) string {
	t.Helper()
	out, err := exec.Command("git", "-C", root, "diff", "--cached", "--name-only", "--no-renames").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.Join(strings.Fields(string(out)), " ")
}

func TestStageAndUnstageCheckTheFilesOfAFolder(t *testing.T) {
	ctx := context.Background()
	s, root := gitRepo(t)
	write(t, root, "mixed/a.txt", "a\n")
	write(t, root, "mixed/s.key", "k\n")
	write(t, root, "clean/b.txt", "b\n")

	for _, p := range []string{"mixed", "mixed/"} {
		err := s.GitStage(ctx, root, []string{"clean/b.txt", p})
		wantForbidden(t, "stage "+p, err)
	}
	if got := staged(t, root); got != "" {
		t.Fatalf("a refused stage staged %q", got)
	}
	if err := s.GitStage(ctx, root, []string{"clean/", "mixed/a.txt"}); err != nil {
		t.Fatal(err)
	}
	if got := staged(t, root); got != "clean/b.txt mixed/a.txt" {
		t.Fatalf("staged = %q", got)
	}

	git(t, root, "add", "mixed/s.key")
	wantForbidden(t, "unstage", s.GitUnstage(ctx, root, []string{"mixed"}))
	if err := s.GitUnstage(ctx, root, []string{"clean"}); err != nil {
		t.Fatal(err)
	}
	if got := staged(t, root); got != "mixed/a.txt mixed/s.key" {
		t.Fatalf("staged = %q", got)
	}
}

// A folder deleted on disk still holds files in the index.
func TestStageChecksADeletedFolder(t *testing.T) {
	ctx := context.Background()
	s, root := gitRepo(t)
	write(t, root, "d/s.key", "k\n")
	write(t, root, "e/plain", "p\n")
	git(t, root, "add", ".")
	git(t, root, "commit", "-q", "-m", "two")
	for _, d := range []string{"d", "e"} {
		if err := os.RemoveAll(filepath.Join(root, d)); err != nil {
			t.Fatal(err)
		}
	}
	wantForbidden(t, "stage", s.GitStage(ctx, root, []string{"d"}))
	if err := s.GitStage(ctx, root, []string{"e"}); err != nil {
		t.Fatal(err)
	}
	if got := staged(t, root); got != "e/plain" {
		t.Fatalf("staged = %q", got)
	}
}

// What git.status can name as a folder, and a file that took a folder's place,
// still stage and unstage.
func TestStageKeepsWorkingForWhatStatusNames(t *testing.T) {
	ctx := context.Background()
	s, root := gitRepo(t)
	write(t, root, "nested/f", "f\n")
	git(t, filepath.Join(root, "nested"), "init", "-q")
	git(t, filepath.Join(root, "nested"), "add", ".")
	git(t, filepath.Join(root, "nested"), "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "n")
	write(t, root, "swap/inner", "i\n")
	git(t, root, "add", "swap")
	git(t, root, "commit", "-q", "-m", "swap")
	if err := os.RemoveAll(filepath.Join(root, "swap")); err != nil {
		t.Fatal(err)
	}
	write(t, root, "swap", "now a file\n")

	st, err := s.GitStatus(ctx, root)
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, e := range st.Entries {
		paths = append(paths, e.Path)
	}
	if err := s.GitStage(ctx, root, paths); err != nil {
		t.Fatalf("stage %v: %v", paths, err)
	}
	if got := staged(t, root); got != "nested swap swap/inner" {
		t.Fatalf("staged = %q", got)
	}
	if err := s.GitUnstage(ctx, root, []string{"nested", "swap", "swap/inner"}); err != nil {
		t.Fatal(err)
	}
	if got := staged(t, root); got != "" {
		t.Fatalf("staged = %q", got)
	}
}

// A commit takes whatever is staged, however it got there: a terminal, or a
// merge that brings a hidden file in.
func TestCommitTakesWhatWasStagedElsewhere(t *testing.T) {
	ctx := context.Background()
	s, root := gitRepo(t)
	write(t, root, "ok.txt", "ok\n")
	write(t, root, "old.key/readme", "k\n")
	git(t, root, "add", ".")
	if _, err := s.GitCommit(ctx, root, "two"); err != nil {
		t.Fatal(err)
	}
	if got := staged(t, root); got != "" {
		t.Fatalf("staged = %q", got)
	}
}

func TestDiffOfAFolderSaysSo(t *testing.T) {
	ctx := context.Background()
	s, root := gitRepo(t)
	write(t, root, "d/a", "a\n")
	for _, isStaged := range []bool{false, true} {
		if isStaged {
			git(t, root, "add", ".")
		} else {
			write(t, root, "u/a", "a\n")
		}
		rel := "u"
		if isStaged {
			rel = "d"
		}
		_, err := s.GitDiff(ctx, root, rel, isStaged)
		if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "one file at a time") {
			t.Errorf("diff %s staged=%v = %v", rel, isStaged, err)
		}
	}
}
