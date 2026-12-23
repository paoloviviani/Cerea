package decide

import "testing"

func TestAWriteIntoGitIsSeenInAnyCase(t *testing.T) {
	pr := NewProtected("/home/u", "/home/u/state")
	for _, p := range []string{".GIT/config", "sub/.Git/hooks/pre-commit"} {
		if _, ok := pr.CIHit(Request{Key: "edit", Workspace: "/w", Patterns: []string{p}}); !ok {
			t.Errorf("%s not seen", p)
		}
	}
	for _, p := range []string{".gitignore", "sub/.gits/config"} {
		if _, ok := pr.CIHit(Request{Key: "edit", Workspace: "/w", Patterns: []string{p}}); ok {
			t.Errorf("%s is not git's own folder", p)
		}
	}
	if glob, _ := pr.CIHit(Request{Key: "edit", Workspace: "/w", Patterns: []string{".github/x"}}); glob == ".git/**" {
		t.Error(".github is not git's own folder")
	}
}

// Invisible characters are dropped from a name here as they are by the files package.
func TestAWriteIntoGitIsSeenWithInvisibleCharacters(t *testing.T) {
	pr := NewProtected("/home/u", "/home/u/state")
	for _, p := range []string{".g\u200cit/config", "sub/.git\ufeff/hooks/pre-commit"} {
		if glob, _ := pr.CIHit(Request{Key: "edit", Workspace: "/w", Patterns: []string{p}}); glob != ".git/**" {
			t.Errorf("%q not seen", p)
		}
	}
}
