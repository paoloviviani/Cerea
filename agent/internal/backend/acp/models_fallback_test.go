package acp

import (
	"testing"

	"galopin/internal/backend"
)

// Without a session in a workspace, the composer's model list (which names no
// workspace on some calls) used to come back empty: caps were filled per folder
// only when a session opened there.

func modelIDs(ms []backend.Model) []string {
	var out []string
	for _, m := range ms {
		out = append(out, m.ID)
	}
	return out
}

func TestModelsWithNoCapsAtAllAreTheEnginesStaticList(t *testing.T) {
	static := []backend.Model{{ID: "devstral", Label: "Devstral"}, {ID: "small", Label: "Small"}}
	b := New(Config{Command: []string{"x"}, Models: func() []backend.Model { return static }})
	got, err := b.Models(t.Context(), "/work/a")
	if err != nil {
		t.Fatal(err)
	}
	if ids := modelIDs(got); len(ids) != 2 || ids[0] != "devstral" || ids[1] != "small" || got[0].Label != "Devstral" {
		t.Fatalf("static list = %+v", got)
	}
	// The static list is a copy: the caller's edits do not reach the engine's list.
	got[0].Label = "changed"
	if static[0].Label != "Devstral" {
		t.Fatal("Models returned the engine's own slice")
	}
}

func TestModelsWithNoCapsAndNoStaticListIsEmpty(t *testing.T) {
	b := New(Config{Command: []string{"x"}})
	got, _ := b.Models(t.Context(), "")
	if len(got) != 0 {
		t.Fatalf("models = %+v, want none", got)
	}
}

func TestModelsAskedWithNoWorkspaceFallBackToTheLastFilledWorkspace(t *testing.T) {
	b := New(Config{Command: []string{"x"}, Models: func() []backend.Model { return []backend.Model{{ID: "static"}} }})
	b.reg.setCaps("/work/x", workspaceCaps{models: []backend.Model{{ID: "from-x"}}})
	for _, dir := range []string{"", "/work/unknown"} {
		got, _ := b.Models(t.Context(), dir)
		if ids := modelIDs(got); len(ids) != 1 || ids[0] != "from-x" {
			t.Fatalf("Models(%q) = %v, want the last filled workspace's [from-x]", dir, ids)
		}
	}
}

func TestModelsForAWorkspaceWithItsOwnCapsAreItsOwn(t *testing.T) {
	b := New(Config{Command: []string{"x"}})
	b.reg.setCaps("/work/x", workspaceCaps{models: []backend.Model{{ID: "from-x"}}})
	b.reg.setCaps("/work/y", workspaceCaps{models: []backend.Model{{ID: "from-y"}}})
	if got, _ := b.Models(t.Context(), "/work/x"); len(got) != 1 || got[0].ID != "from-x" {
		t.Fatalf("x = %+v", got)
	}
	// The last filled is y, but x has its own: x never answers with y's.
	if got, _ := b.Models(t.Context(), "/work/x"); got[0].ID == "from-y" {
		t.Fatal("x answered with y's models")
	}
	if got, _ := b.Models(t.Context(), ""); len(got) != 1 || got[0].ID != "from-y" {
		t.Fatalf("empty dir = %+v, want the last filled (y)", got)
	}
}

func TestCapsOnlyForOneWorkspaceAnswersAnyAskWithIt(t *testing.T) {
	b := New(Config{Command: []string{"x"}})
	b.reg.setCaps("/work/x", workspaceCaps{modes: []backend.Mode{{ID: "ask"}}, models: []backend.Model{{ID: "m1"}}})
	if got, _ := b.Models(t.Context(), ""); len(got) != 1 || got[0].ID != "m1" {
		t.Fatalf("empty dir models = %+v", got)
	}
	if got, _ := b.Modes(t.Context(), ""); len(got) != 1 || got[0].ID != "ask" {
		t.Fatalf("empty dir modes = %+v", got)
	}
}

func TestEmptyCapsAreNeverStored(t *testing.T) {
	b := New(Config{Command: []string{"x"}})
	b.reg.setCaps("/work/x", workspaceCaps{models: []backend.Model{{ID: "m"}}})
	b.reg.setCaps("/work/z", workspaceCaps{})
	if got, _ := b.Models(t.Context(), "/work/z"); len(got) != 1 || got[0].ID != "m" {
		t.Fatalf("an empty fill replaced the last real one: %+v", got)
	}
}
