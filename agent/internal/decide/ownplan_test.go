package decide

import (
	"path/filepath"
	"testing"

	"galopin/internal/permrules"
)

// An agent whose plan folder lies among galopin's own files reads and writes its
// plans there, and nothing else of galopin's.
func TestOwnPlanDir(t *testing.T) {
	own := t.TempDir()
	plans := filepath.Join(own, "plans")
	p := Policy{PlanDirs: []string{plans}, OwnPlanDirs: []string{plans}, Protected: NewProtected(t.TempDir(), own)}
	ask := func(mode permrules.Action, key, path string) Verdict {
		return Decide(p, State{Mode: mode}, Request{Key: key, Patterns: []string{path}, Workspace: t.TempDir()}).Verdict
	}
	plan := filepath.Join(plans, "a.md")
	for _, key := range []string{"edit", "read"} {
		if got := ask(permrules.Deny, key, plan); got != Once {
			t.Errorf("%s of a plan on Plan: %v", key, got)
		}
		for _, path := range []string{filepath.Join(plans, "a.sh"), filepath.Join(own, "a.md"), filepath.Join(plans, "..", "a.md")} {
			if got := ask(permrules.Allow, key, path); got != Reject {
				t.Errorf("%s of %s: %v", key, path, got)
			}
		}
	}
	p.OwnPlanDirs = nil
	if got := ask(permrules.Allow, "edit", plan); got != Reject {
		t.Errorf("without an own plan dir: %v", got)
	}
}
