package decide

import "testing"

func TestAWriteIntoGitIsSeenInAnyCase(t *testing.T) {
	pr := NewProtected("/home/u", "/home/u/state")
	for _, p := range []string{".GIT/config", "sub/.Git/hooks/pre-commit"} {
		if _, ok := pr.CIHit(Request{Key: "edit", Workspace: "/w", Patterns: []string{p}}); !ok {
			t.Errorf("%s not seen", p)
		}
	}
	if _, ok := pr.CIHit(Request{Key: "edit", Workspace: "/w", Patterns: []string{".gitignore"}}); ok {
		t.Error(".gitignore is not git's own folder")
	}
}
