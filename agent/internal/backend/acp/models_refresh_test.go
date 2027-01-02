package acp

import (
	"testing"

	"galopin/internal/backend"
)

// A folder without a list goes by the folder the user asked about, whichever was
// read after it.
func TestLastCapsAfterReadingEveryFolder(t *testing.T) {
	r := newRegistry()
	r.setCaps("/home", workspaceCaps{models: []backend.Model{{ID: "home"}}})
	r.setCaps("/project", workspaceCaps{models: []backend.Model{{ID: "project"}}})
	r.setLastCaps("/home")
	r.setLastCaps("/unknown")
	if m := r.getCaps("").models; len(m) != 1 || m[0].ID != "home" {
		t.Errorf("without a folder: %+v", m)
	}
	if m := r.getCaps("/project").models; len(m) != 1 || m[0].ID != "project" {
		t.Errorf("the project: %+v", m)
	}
}
