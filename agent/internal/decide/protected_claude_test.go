package decide

import (
	"path/filepath"
	"testing"

	"galopin/internal/permrules"
)

// The user's own Claude Code: its sign-in is closed to every step, and its
// settings are not written; the rest of its folder is as any other.
func TestClaudeSignInAndSettings(t *testing.T) {
	home, other := t.TempDir(), t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", other)
	p := Policy{Protected: NewProtected(home, filepath.Join(home, "state"))}
	ws := t.TempDir()
	verdict := func(mode permrules.Action, key, word string) Verdict {
		r := Request{Key: key, Patterns: []string{word}, Workspace: ws}
		if key == "bash" {
			r.Command = word
		}
		return Decide(p, State{Mode: mode}, r).Verdict
	}
	for _, mode := range []permrules.Action{permrules.Ask, permrules.Allow} {
		for _, dir := range []string{filepath.Join(home, ".claude"), other} {
			for _, f := range []string{".credentials.json", "sessions/12.key"} {
				path := filepath.Join(dir, f)
				for key, word := range map[string]string{"read": path, "edit": path, "bash": "cat " + path} {
					if got := verdict(mode, key, word); got != Reject {
						t.Errorf("%s %s on %s: %v", key, word, mode, got)
					}
				}
			}
			for _, f := range []string{"settings.json", "settings.local.json"} {
				path := filepath.Join(dir, f)
				for key, word := range map[string]string{"edit": path, "bash": "echo x > " + path} {
					if got := verdict(mode, key, word); got != Reject {
						t.Errorf("%s %s on %s: %v", key, word, mode, got)
					}
				}
				if got := verdict(mode, "read", path); got == Reject {
					t.Errorf("reading %s on %s is refused", path, mode)
				}
			}
			if got := verdict(mode, "edit", filepath.Join(dir, "settings-new.json")); got != Reject {
				t.Errorf("another settings file in %s: %v", dir, got)
			}
			for _, f := range []string{"projects/p/s/tool-results/x.txt", "projects/p/memory/MEMORY.md", "plans/p.md", "CLAUDE.md"} {
				for _, key := range []string{"read", "edit"} {
					if got := verdict(mode, key, filepath.Join(dir, f)); got == Reject {
						t.Errorf("%s of %s on %s is refused", key, f, mode)
					}
				}
			}
		}
		if got := verdict(mode, "read", filepath.Join(home, ".claude.json")); got != Reject {
			t.Errorf("~/.claude.json on %s: %v", mode, got)
		}
		// a project's own are its setup, not the user's
		if got := verdict(mode, "edit", filepath.Join(ws, ".claude", "settings.json")); got == Reject {
			t.Errorf("a project's settings on %s are refused", mode)
		}
	}
}
