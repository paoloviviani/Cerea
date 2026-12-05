package backend

import (
	"strings"
	"testing"
)

func TestRefusalNotesAlwaysTellTheModelToContinue(t *testing.T) {
	for name, got := range map[string]string{
		"policy":          PolicyRefusalNote("Not here."),
		"policy no stop":  PolicyRefusalNote("Not here"),
		"policy empty":    PolicyRefusalNote(""),
		"user":            UserDeclinedNote(""),
		"user with words": UserDeclinedNote("  no, use notes.md "),
	} {
		if !strings.Contains(got, "Continue without this action") {
			t.Errorf("%s: %q does not tell the model to carry on", name, got)
		}
	}
	if got := PolicyRefusalNote("Not here"); !strings.Contains(got, "Refused by this machine's policy: Not here. ") {
		t.Errorf("a reason without a full stop is not punctuated: %q", got)
	}
	if got := UserDeclinedNote(" no, use notes.md "); !strings.Contains(got, "They said: no, use notes.md.") {
		t.Errorf("the person's words are not quoted trimmed: %q", got)
	}
	if got := UserDeclinedNote(strings.Repeat("é", 2000)); len(got) > 1500 {
		t.Errorf("feedback is not capped: %d bytes", len(got))
	}
}
