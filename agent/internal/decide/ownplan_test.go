package decide

import (
	"os"
	"path/filepath"
	"testing"

	"galopin/internal/permrules"
)

// An agent whose plan folder lies among galopin's own files reads and writes the
// asking session's plan there, and nothing else of galopin's.
func TestOwnPlan(t *testing.T) {
	own := t.TempDir()
	plans := filepath.Join(own, "plans")
	if err := os.MkdirAll(plans, 0o700); err != nil {
		t.Fatal(err)
	}
	// links, among the plans, to what is not the session's
	for name, to := range map[string]string{
		"mine-agent-l.md": filepath.Join(own, "secret.md"), "mine-agent-o.md": filepath.Join(plans, "other.md"),
		"mine-agent-d.md": filepath.Join(own, "new.json"),
	} {
		if err := os.Symlink(to, filepath.Join(plans, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{filepath.Join(own, "secret.md"), filepath.Join(plans, "other.md")} {
		if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(own, filepath.Join(plans, "d")); err != nil {
		t.Fatal(err)
	}
	p := Policy{PlanDirs: []string{plans}, OwnPlan: filepath.Join(plans, "mine"), Protected: NewProtected(t.TempDir(), own)}
	ask := func(mode permrules.Action, key, path string) Verdict {
		return Decide(p, State{Mode: mode}, Request{Key: key, Patterns: []string{path}, Workspace: t.TempDir()}).Verdict
	}
	for _, key := range []string{"edit", "read"} {
		for _, f := range []string{"mine.md", "mine-agent-a1.md"} {
			if got := ask(permrules.Deny, key, filepath.Join(plans, f)); got != Once {
				t.Errorf("%s of %s on Plan: %v", key, f, got)
			}
		}
		for _, f := range []string{"other.md", "mine.sh", "minex.md", "sub/mine.md", "d/secret.md", "../mine.md",
			"mine-agent-l.md", "mine-agent-o.md", "mine-agent-d.md"} {
			if got := ask(permrules.Allow, key, plans+"/"+f); got != Reject {
				t.Errorf("%s of %s: %v", key, f, got)
			}
		}
	}
	// name not known yet: a new file, never one that is there
	p.OwnPlan = plans + string(filepath.Separator)
	for f, want := range map[string]Verdict{"new.md": Once, "other.md": Reject, "mine-agent-d.md": Reject, "sub/new.md": Reject, "new.sh": Reject} {
		if got := ask(permrules.Deny, "edit", plans+"/"+f); got != want {
			t.Errorf("unnamed, %s: %v", f, got)
		}
	}
	p.OwnPlan = ""
	if got := ask(permrules.Allow, "edit", filepath.Join(plans, "mine.md")); got != Reject {
		t.Errorf("without a plan of its own: %v", got)
	}
}
