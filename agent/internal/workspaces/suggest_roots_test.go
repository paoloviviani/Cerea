package workspaces

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// realTempDir is a temp dir with no symlink above it (a Mac's is under one).
func realTempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

// shown renders an answer as "path" or "path>" (a step on the way to a root).
func shown(t *testing.T, base, prefix string, roots []string) string {
	t.Helper()
	got, err := Suggest(prefix, roots)
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, d := range got {
		rel := strings.TrimPrefix(d.Path, base+"/")
		if d.LeadsToRoot {
			rel += ">"
		}
		out = append(out, rel)
	}
	return strings.Join(out, " ")
}

func symlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlinks unsupported: %v", err)
	}
}

// homeWithRoot is a home holding ~/Documents/X (the root), with folders
// beside every step of the way that must never be named.
func homeWithRoot(t *testing.T) (home, root string) {
	t.Helper()
	home = realTempDir(t)
	t.Setenv("HOME", home)
	mkdirs(t, home, "Documents/X/inside", "Documents/X2", "Documents/Private", "Downloads", "Secrets", ".ssh")
	return home, filepath.Join(home, "Documents", "X")
}

func TestSuggestLeadsToARootAndNamesNothingElse(t *testing.T) {
	home, root := homeWithRoot(t)
	up := filepath.Dir(home) + "/"
	for _, tc := range []struct{ prefix, want string }{
		{"~", "Documents>"},
		{"~/", "Documents>"},
		{"~/Doc", "Documents>"},
		{home + "/D", "Documents>"},
		{"~/Sec", ""},
		{"~/.", ""},
		{"~/Documents", "Documents>"},
		{"~/Documents/", "Documents/X"},
		{"~/Documents/X", "Documents/X"},
		{"~/Documents/X/", "Documents/X/inside"},
		{"~/Documents/Private/", ""},
		{"~/Secrets/", ""},
		{up, home + ">"},
	} {
		if got := shown(t, home, tc.prefix, []string{root}); got != tc.want {
			t.Errorf("Suggest(%q) = %q, want %q", tc.prefix, got, tc.want)
		}
	}
}

func TestSuggestEmptyPrefixGivesTheRoots(t *testing.T) {
	home, root := homeWithRoot(t)
	mkdirs(t, home, ".work/repo/.git")
	hidden := filepath.Join(home, ".work", "repo")
	got, err := Suggest("", []string{root, hidden, filepath.Join(home, "gone"), root})
	if err != nil {
		t.Fatal(err)
	}
	want := []Directory{{Path: root, Name: "X"}, {Path: hidden, Name: "repo", IsGitRepo: true}}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Errorf("got %+v, want %+v", got, want)
	}
}

func TestSuggestEmptyPrefixWithoutRootsListsHome(t *testing.T) {
	home := realTempDir(t)
	t.Setenv("HOME", home)
	mkdirs(t, home, "proj", ".hidden")
	if got := shown(t, home, "", nil); got != "proj" {
		t.Errorf("got %q, want the home's folders", got)
	}
}

func TestSuggestShowsAHiddenFolderOnlyWhenItLeadsToARoot(t *testing.T) {
	home := realTempDir(t)
	t.Setenv("HOME", home)
	mkdirs(t, home, ".config/tool", ".cache")
	root := filepath.Join(home, ".config", "tool")
	if got := shown(t, home, "~/", []string{root}); got != ".config>" {
		t.Errorf("got %q", got)
	}
}

// A root written through a symlinked parent (a Mac's /tmp and /var).
func TestSuggestThroughASymlinkedParent(t *testing.T) {
	dir := realTempDir(t)
	mkdirs(t, dir, "private/var/proj/inside", "private/var/other", "private/secret")
	symlink(t, filepath.Join(dir, "private", "var"), filepath.Join(dir, "var"))
	// Points above the root without being written in it: not named.
	symlink(t, filepath.Join(dir, "private"), filepath.Join(dir, "shortcut"))
	symlink(t, "/", filepath.Join(dir, "slash"))
	root := filepath.Join(dir, "var", "proj")

	for _, tc := range []struct{ prefix, want string }{
		{dir + "/", "private> var>"},
		{dir + "/var/", "var/proj"},
		{dir + "/private/var/", "private/var/proj"},
		{dir + "/private/", "private/var>"},
		{dir + "/var/proj/", "var/proj/inside"},
		{dir + "/shortcut/", "shortcut/var>"},
	} {
		if got := shown(t, dir, tc.prefix, []string{root}); got != tc.want {
			t.Errorf("Suggest(%q) = %q, want %q", tc.prefix, got, tc.want)
		}
	}

	// Configured by its real path, the symlink is not part of the way.
	real := filepath.Join(dir, "private", "var", "proj")
	if got := shown(t, dir, dir+"/", []string{real}); got != "private>" {
		t.Errorf("real root: got %q", got)
	}
}

// A root that is itself a symlink, and a symlink in the middle of a root's
// path that jumps elsewhere: the way as written is offered, and nothing beside
// where it really lands.
func TestSuggestASymlinkedRootAndAJumpInTheWay(t *testing.T) {
	dir := realTempDir(t)
	mkdirs(t, dir, "data/proj/inside", "data/private", "work/beside")
	symlink(t, filepath.Join(dir, "data", "proj"), filepath.Join(dir, "work", "rootlink"))
	root := filepath.Join(dir, "work", "rootlink")
	if got := shown(t, dir, dir+"/", []string{root}); got != "data> work>" {
		t.Errorf("top: got %q", got)
	}
	if got := shown(t, dir, dir+"/work/", []string{root}); got != "work/rootlink" {
		t.Errorf("work: got %q", got)
	}
	if got := shown(t, dir, dir+"/data/", []string{root}); got != "data/proj" {
		t.Errorf("data: got %q", got)
	}

	symlink(t, filepath.Join(dir, "data"), filepath.Join(dir, "work", "jump"))
	jumped := filepath.Join(dir, "work", "jump", "proj")
	// rootlink points into this root too, so it is inside it.
	if got := shown(t, dir, dir+"/work/", []string{jumped}); got != "work/jump> work/rootlink" {
		t.Errorf("jump: got %q", got)
	}
	if got := shown(t, dir, dir+"/work/jump/", []string{jumped}); got != "work/jump/proj" {
		t.Errorf("after the jump: got %q", got)
	}
}

func TestSuggestMatchesCaseExactlyWhereTheFileSystemDoes(t *testing.T) {
	home, root := homeWithRoot(t)
	mkdirs(t, home, "documents")
	if info, _ := os.ReadDir(home); len(info) < 5 {
		t.Skip("this file system ignores case")
	}
	if got := shown(t, home, "~/doc", []string{root}); got != "" {
		t.Errorf("~/doc = %q, want nothing: documents is another folder", got)
	}
	if got := shown(t, home, "~/", []string{root}); got != "Documents>" {
		t.Errorf("~/ = %q", got)
	}
	if got := shown(t, home, "~/documents/", []string{root}); got != "" {
		t.Errorf("~/documents/ = %q, want nothing", got)
	}
}

// ignoreCase makes the stat case matching rests on behave as on a Mac.
func ignoreCase(t *testing.T) {
	t.Helper()
	realLstat := lstatPath
	t.Cleanup(func() { lstatPath = realLstat })
	lstatPath = func(p string) (fs.FileInfo, error) { return os.Lstat(onDisk(p)) }
}

// onDisk rewrites path with each component spelled as the directory lists it.
func onDisk(path string) string {
	out := "/"
	for _, part := range strings.Split(strings.Trim(path, "/"), "/") {
		entries, _ := os.ReadDir(out)
		for _, e := range entries {
			if strings.EqualFold(e.Name(), part) {
				part = e.Name()
				if e.Name() == part {
					break
				}
			}
		}
		out = filepath.Join(out, part)
	}
	return out
}

func TestSuggestIgnoresCaseWhereTheFileSystemDoes(t *testing.T) {
	home, root := homeWithRoot(t)
	ignoreCase(t)
	for _, tc := range []struct{ prefix, want string }{
		{"~/doc", "Documents>"},
		{"~/DOCUMENTS/", "Documents/X"},
		{"~/documents/x", "Documents/X"},
		{"~/documents/x/", "Documents/X/inside"},
		{"~/documents/x/IN", "Documents/X/inside"},
		{"~/sec", ""},
	} {
		if got := shown(t, home, tc.prefix, []string{root}); got != tc.want {
			t.Errorf("Suggest(%q) = %q, want %q", tc.prefix, got, tc.want)
		}
	}
	// What is offered for a wrongly-cased prefix can be added.
	reg, err := Load(filepath.Join(t.TempDir(), "w.json"))
	if err != nil {
		t.Fatal(err)
	}
	got, err := Suggest("~/documents/x/in", []string{root})
	if err != nil || len(got) != 1 {
		t.Fatalf("got %v, %v", got, err)
	}
	if _, err := reg.Create("inside", got[0].Path, []string{root}); err != nil {
		t.Errorf("creating the suggestion: %v", err)
	}
}

func TestSuggestPutsExactCaseFirst(t *testing.T) {
	home := realTempDir(t)
	t.Setenv("HOME", home)
	mkdirs(t, home, "Docs", "docs-old")
	ignoreCase(t)
	if got := shown(t, home, "~/doc", nil); got != "docs-old Docs" {
		t.Errorf("got %q, want the exact match first", got)
	}
}

func TestCreateInAFolderAboveARootNamesTheAllowedFolders(t *testing.T) {
	home, root := homeWithRoot(t)
	reg, err := Load(filepath.Join(t.TempDir(), "w.json"))
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(home, "Downloads")
	_, err = reg.Create("d", filepath.Join(home, "Documents"), []string{root, other})
	if err == nil {
		t.Fatal("a folder above a root must be refused")
	}
	if !strings.Contains(err.Error(), root+", "+other) {
		t.Errorf("error does not name the allowed folders: %v", err)
	}
}

// A symlink that only points at a folder on the way is not another spelling
// of it: it is not named, and no folder is listed twice.
func TestSuggestLeavesOutASymlinkThatDiffersOnlyInCase(t *testing.T) {
	home, root := homeWithRoot(t)
	if _, err := os.Lstat(filepath.Join(home, "documents")); err == nil {
		t.Skip("this file system ignores case")
	}
	symlink(t, "Documents", filepath.Join(home, "documents"))
	if got := shown(t, home, "~/", []string{root}); got != "Documents>" {
		t.Errorf("~/ = %q, want only the folder itself", got)
	}
}

// unlistable makes listing each dir fail, as for a folder that may be passed
// through but not read (which a test run as root cannot set up for real).
func unlistable(t *testing.T, dirs ...string) {
	t.Helper()
	real := readDir
	t.Cleanup(func() { readDir = real })
	readDir = func(p string) ([]os.DirEntry, error) {
		if slices.Contains(dirs, p) {
			return nil, fs.ErrPermission
		}
		return real(p)
	}
}

func TestSuggestOffersTheWayThroughAFolderThatCannotBeListed(t *testing.T) {
	home, root := homeWithRoot(t)
	mkdirs(t, home, ".work/repo")
	documents := filepath.Join(home, "Documents")
	unlistable(t, home, documents, filepath.Join(home, "Secrets"))
	roots := []string{root, filepath.Join(home, ".work", "repo")}
	for _, tc := range []struct{ prefix, want string }{
		{"~/", ".work> Documents>"},
		{"~/Doc", "Documents>"},
		{"~/Sec", ""},
		{"~/Documents/", "Documents/X"},
		{"~/Secrets/", ""},
	} {
		if got := shown(t, home, tc.prefix, roots); got != tc.want {
			t.Errorf("Suggest(%q) = %q, want %q", tc.prefix, got, tc.want)
		}
	}
	// Without configured roots there is no way to point along.
	if got := shown(t, home, "~/", nil); got != "" {
		t.Errorf("no roots: got %q", got)
	}
}

// The root "/" allows everything below it, and no other root gains anything.
func TestWithinAny(t *testing.T) {
	for _, tc := range []struct {
		root, path string
		want       bool
	}{
		{"/", "/", true},
		{"/", "/a", true},
		{"/", "/a/b", true},
		{"/a", "/a", true},
		{"/a", "/a/b", true},
		{"/a", "/ab", false},
		{"/a", "/", false},
	} {
		if got := withinAny([]string{tc.root}, tc.path); got != tc.want {
			t.Errorf("withinAny(%q, %q) = %v, want %v", tc.root, tc.path, got, tc.want)
		}
	}
}

func TestSuggestUnderTheRootSlash(t *testing.T) {
	home := realTempDir(t)
	t.Setenv("HOME", home)
	mkdirs(t, home, "proj")
	if got := shown(t, home, "~/", []string{"/"}); got != "proj" {
		t.Errorf("got %q, want proj, allowed and not a step on the way", got)
	}
}
