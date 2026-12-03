package turnchanges

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func repo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	run := func(args ...string) {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	run("init", "-q")
	run("config", "user.email", "t@example.com")
	run("config", "user.name", "t")
	write(t, dir, "a.txt", "one\ntwo\nthree\n")
	write(t, dir, "b.txt", "bee\n")
	write(t, dir, ".gitignore", "ignored.log\n")
	run("add", "-A")
	run("commit", "-q", "-m", "init")
	return dir
}

func write(t *testing.T, dir, name, body string) {
	t.Helper()
	p := filepath.Join(dir, name)
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func byPath(r Result) map[string]Change {
	m := map[string]Change{}
	for _, c := range r.Files {
		m[c.Path] = c
	}
	return m
}

func TestTurnIsTheDifferenceBetweenItsTwoSnapshots(t *testing.T) {
	dir := repo(t)
	ctx := context.Background()
	tr := New()
	t.Cleanup(func() { tr.Forget("s") })

	// A change made before the turn is not the turn's.
	write(t, dir, "b.txt", "bee\nbefore the turn\n")

	tr.Begin(ctx, "s", dir)
	tr.Note("s", "m1")
	write(t, dir, "a.txt", "one\nTWO\nthree\n")        // an edit tool
	write(t, dir, "new/c.txt", "created by a shell\n") // a shell write, no tool event
	write(t, dir, "ignored.log", "noise\n")
	tr.End(ctx, "s")

	// The second turn changes b.txt only.
	tr.Begin(ctx, "s", dir)
	tr.Note("s", "m2")
	write(t, dir, "b.txt", "bee\nafter\n")
	tr.End(ctx, "s")

	res, err := tr.Changes(ctx, "s", dir, "m1", nil)
	if err != nil {
		t.Fatal(err)
	}
	got := byPath(res)
	if len(got) != 2 || res.Scope != "turn" || res.Running {
		t.Fatalf("turn 1 = %+v", res)
	}
	if c := got["a.txt"]; c.Status != Modified || c.Before != "one\ntwo\nthree\n" || c.After != "one\nTWO\nthree\n" || c.Additions != 1 || c.Deletions != 1 {
		t.Errorf("a.txt = %+v", c)
	}
	if c := got["new/c.txt"]; c.Status != Added || c.After != "created by a shell\n" {
		t.Errorf("new/c.txt = %+v", c)
	}
	if _, ok := got["b.txt"]; ok {
		t.Error("b.txt changed before the turn and in the next one, not in turn 1")
	}

	res, err = tr.Changes(ctx, "s", dir, "m2", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := byPath(res); len(got) != 1 || got["b.txt"].Before != "bee\nbefore the turn\n" {
		t.Errorf("turn 2 = %+v", res)
	}

	// The session scope spans both turns, from the first snapshot.
	res, _ = tr.Changes(ctx, "s", dir, "", nil)
	if got := byPath(res); res.Scope != "session" || len(got) != 3 || got["b.txt"].Before != "bee\nbefore the turn\n" {
		t.Errorf("session = %+v", res)
	}
	if _, err := tr.Changes(ctx, "s", dir, "nope", nil); err != ErrUnknownTurn {
		t.Errorf("unknown message = %v", err)
	}
}

func TestRunningTurnShowsChangesSoFarAndLeavesTheRealIndexAlone(t *testing.T) {
	dir := repo(t)
	ctx := context.Background()
	tr := New()
	t.Cleanup(func() { tr.Forget("s") })
	tr.Begin(ctx, "s", dir)
	tr.Note("s", "m1")
	write(t, dir, "a.txt", "changed\n")
	res, err := tr.Changes(ctx, "s", dir, "m1", nil)
	if err != nil || !res.Running || len(res.Files) != 1 {
		t.Fatalf("running = %+v, %v", res, err)
	}
	// The user's index is untouched: the change is still unstaged.
	out, _ := exec.Command("git", "-C", dir, "diff", "--cached", "--name-only").Output()
	if len(out) != 0 {
		t.Errorf("snapshot staged %q in the real index", out)
	}
}

func TestHiddenBinaryAndLargeFilesAreMarkedNotRead(t *testing.T) {
	dir := repo(t)
	ctx := context.Background()
	tr := New()
	t.Cleanup(func() { tr.Forget("s") })
	tr.Begin(ctx, "s", dir)
	tr.Note("s", "m1")
	write(t, dir, "secret.key", "TOPSECRET\n")
	write(t, dir, "bin.dat", "a\x00b")
	big := make([]byte, MaxFileBytes+10)
	for i := range big {
		big[i] = 'x'
	}
	write(t, dir, "big.txt", string(big))
	tr.End(ctx, "s")
	res, _ := tr.Changes(ctx, "s", dir, "m1", func(rel string) bool { return rel == "secret.key" })
	got := byPath(res)
	if c := got["secret.key"]; !c.Redacted || c.After != MarkerProtected {
		t.Errorf("secret.key = %+v", c)
	}
	if c := got["bin.dat"]; !c.Binary || c.After != MarkerBinary {
		t.Errorf("bin.dat = %+v", c)
	}
	if c := got["big.txt"]; !c.Large || c.After != MarkerLarge {
		t.Errorf("big.txt = %+v", c)
	}
}

func TestNotARepo(t *testing.T) {
	dir := t.TempDir()
	tr := New()
	tr.Begin(context.Background(), "s", dir)
	tr.Note("s", "m1")
	if _, err := tr.Changes(context.Background(), "s", dir, "m1", nil); err != ErrNotARepo {
		t.Errorf("err = %v, want ErrNotARepo", err)
	}
}

func TestWorkspaceInsideARepoSeesWorkspaceRelativePaths(t *testing.T) {
	root := repo(t)
	write(t, root, "sub/x.txt", "x\n")
	_ = exec.Command("git", "-C", root, "add", "-A").Run()
	_ = exec.Command("git", "-C", root, "commit", "-q", "-m", "sub").Run()
	dir := filepath.Join(root, "sub")
	ctx := context.Background()
	tr := New()
	t.Cleanup(func() { tr.Forget("s") })
	tr.Begin(ctx, "s", dir)
	tr.Note("s", "m1")
	write(t, dir, "x.txt", "y\n")
	write(t, root, "a.txt", "outside\n")
	tr.End(ctx, "s")
	res, err := tr.Changes(ctx, "s", dir, "m1", nil)
	if err != nil || len(res.Files) != 1 || res.Files[0].Path != "x.txt" {
		t.Fatalf("res = %+v, %v", res, err)
	}
}
