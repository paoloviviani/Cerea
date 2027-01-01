package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"galopin/internal/backend"
)

type differBackend struct {
	*fakeBackend
	diffs []backend.FileDiff
}

func (b differBackend) Diff(context.Context, string, string) ([]backend.FileDiff, error) {
	return append([]backend.FileDiff(nil), b.diffs...), nil
}

func diffFor(t *testing.T, mc *machine, sessionID string) map[string]any {
	t.Helper()
	res, operr := mc.Handle(context.Background(), "session.diff", mustJSONArgs(t, map[string]any{"sessionId": sessionID}))
	if operr != nil {
		t.Fatalf("session.diff: %+v", operr)
	}
	raw, _ := json.Marshal(res)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return out
}

// session.diff shows of each file what session.changes shows of it: everything
// but galopin's own (ADR 0180).
func TestSessionDiffHidesWhatSessionChangesHides(t *testing.T) {
	for _, sub := range []string{"", "nested"} {
		mc := newTestMachine(t, &fakeBackend{})
		repo := gitWorkspaceSession(t, mc, "root")
		write := func(rel, body string) {
			t.Helper()
			p := filepath.Join(repo, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		git := func(args ...string) {
			t.Helper()
			if out, err := exec.Command("git", append([]string{"-C", repo}, args...)...).CombinedOutput(); err != nil {
				t.Fatalf("git %v: %v %s", args, err, out)
			}
		}
		names := []string{"nested/own/state.json", "nested/.env", "nested/id_rsa", "nested/plain.txt"}
		for _, n := range names {
			write(n, "old "+n+"\n")
		}
		git("add", "-A", "-f")
		git("commit", "-q", "-m", "files")
		for _, n := range names {
			write(n, "new "+n+"\n")
		}
		if err := os.Symlink(filepath.Join(repo, "nested", "own", "state.json"), filepath.Join(repo, "nested", "link.json")); err != nil {
			t.Skip("no links here")
		}
		mc.ownPaths = []string{filepath.Join(repo, "nested", "own")}
		dir := filepath.Join(repo, sub)
		w, err := mc.workspaces.Create("w", dir, nil)
		if err != nil {
			t.Fatal(err)
		}
		mc.trackSession(w, backend.Session{ID: "s1"})

		diff := diffFor(t, mc, "s1")
		changes := changesFor(t, mc, `{"sessionId":"s1","messageId":"unseen"}`)
		for _, n := range append(names, "nested/link.json") {
			d, c := fileNamed(diff, n), fileNamed(changes, n)
			if d == nil || c == nil {
				t.Fatalf("%q %s not listed: %v", sub, n, diff)
			}
			if d["before"] != c["before"] || d["after"] != c["after"] {
				t.Errorf("%q %s: diff %v, changes %v", sub, n, d, c)
			}
			hidden := n == "nested/own/state.json" || n == "nested/link.json"
			for _, side := range []string{"before", "after"} {
				text, _ := d[side].(string)
				if hidden && (text == "old nested/own/state.json\n" || text == "new nested/own/state.json\n") {
					t.Errorf("%q %s %s holds the own file", sub, n, side)
				}
			}
		}
		for _, n := range []string{"nested/plain.txt", "nested/.env", "nested/id_rsa"} {
			if got := fileNamed(diff, n)["before"]; got != "old "+n+"\n" {
				t.Errorf("%q %s before = %v", sub, n, got)
			}
		}
		if got := fileNamed(diff, "nested/own/state.json")["before"]; got == "old nested/own/state.json\n" {
			t.Errorf("%q own file shown", sub)
		}
	}
}

// Outside git the engine's own diff is filtered the same way.
func TestSessionDiffFiltersTheEnginesDiff(t *testing.T) {
	back := differBackend{fakeBackend: &fakeBackend{}}
	for _, n := range []string{"state/credentials.json", "id_rsa", ".env", "a.txt"} {
		back.diffs = append(back.diffs, backend.FileDiff{Path: n, Before: "old", After: "new"})
	}
	mc := newTestMachine(t, back)
	trackTestSession(t, mc, "s1")
	dir, _, operr := mc.resolveSession("s1")
	if operr != nil {
		t.Fatal(operr.Message)
	}
	mc.ownPaths = []string{filepath.Join(dir, "state")}
	if err := os.MkdirAll(mc.ownPaths[0], 0o700); err != nil {
		t.Fatal(err)
	}
	res := diffFor(t, mc, "s1")
	if f := fileNamed(res, "state/credentials.json"); f == nil || f["before"] == "old" || f["after"] == "new" {
		t.Errorf("own file = %v", f)
	}
	for _, n := range []string{"id_rsa", ".env", "a.txt"} {
		if f := fileNamed(res, n); f["before"] != "old" || f["after"] != "new" {
			t.Errorf("%s = %v", n, f)
		}
	}
}
