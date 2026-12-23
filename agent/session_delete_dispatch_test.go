package main

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"galopin/internal/backend"
)

// session.delete answers confirmed only when the engine did; session.get and
// session.delete look again before not_found; session.list says when it is not whole.

type deletingBackend struct {
	*fakeBackend
	deleteErr error
	sessions  map[string][]backend.Session // by directory
	cut       map[string]bool
	failing   map[string]bool
	memory    bool
}

func (f *deletingBackend) DeleteSession(context.Context, string, string) error { return f.deleteErr }
func (f *deletingBackend) ListsFromMemory() bool                               { return f.memory }
func (f *deletingBackend) ListSessionsComplete(_ context.Context, dir string) ([]backend.Session, bool, error) {
	if f.failing[dir] {
		return nil, false, errors.New("listing failed")
	}
	return f.sessions[dir], !f.cut[dir], nil
}
func (f *deletingBackend) GetSession(_ context.Context, _, id string) (backend.Session, error) {
	return backend.Session{ID: id}, nil
}

func newDeletingMachine(t *testing.T) (*machine, *deletingBackend, string, string) {
	t.Helper()
	back := &deletingBackend{fakeBackend: &fakeBackend{}, sessions: map[string][]backend.Session{}, cut: map[string]bool{}, failing: map[string]bool{}}
	mc := newTestMachine(t, back)
	live, err := mc.workspaces.Create("live", t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	old, err := mc.workspaces.Create("old", t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := mc.workspaces.Archive(old.ID); err != nil {
		t.Fatal(err)
	}
	return mc, back, live.Path, old.Path
}

func deleteOp(mc *machine, op, id string) (map[string]any, string) {
	res, operr := mc.Handle(context.Background(), op, json.RawMessage(`{"sessionId":"`+id+`"}`))
	if operr != nil {
		return nil, operr.Code
	}
	m, _ := res.(map[string]any)
	return m, ""
}

func TestSessionDeleteCodes(t *testing.T) {
	for name, c := range map[string]struct {
		err  error
		code string
	}{
		"confirmed":   {nil, ""},
		"unsupported": {backend.ErrDeleteUnsupported, "unsupported"},
		"no answer":   {backend.ErrDeleteNoAnswer, "unavailable"},
		"refused":     {errors.New("no"), "backend"},
	} {
		for _, op := range []string{"session.delete", "session.archive"} {
			mc, back, _, _ := newDeletingMachine(t)
			trackTestSession(t, mc, "s1")
			back.deleteErr = c.err
			res, code := deleteOp(mc, op, "s1")
			if code != c.code || (c.err == nil && res["confirmed"] != true) {
				t.Errorf("%s %s: code %q result %v", name, op, code, res)
			}
		}
	}
}

func TestAnUntrackedSessionIsLookedForBeforeNotFound(t *testing.T) {
	for _, op := range []string{"session.get", "session.delete"} {
		mc, back, live, old := newDeletingMachine(t)
		back.sessions[old] = []backend.Session{{ID: "in-archived"}}
		if _, code := deleteOp(mc, op, "in-archived"); code != "" {
			t.Errorf("%s: a session of an archived workspace: %q", op, code)
		}
		if _, code := deleteOp(mc, op, "nowhere"); code != "not_found" {
			t.Errorf("%s: an id no whole listing has: %q", op, code)
		}
		back.cut[live] = true
		if _, code := deleteOp(mc, op, "nowhere"); code != "unavailable" {
			t.Errorf("%s: a cut listing: %q", op, code)
		}
		back.cut[live], back.failing[old] = false, true
		if _, code := deleteOp(mc, op, "nowhere"); code != "unavailable" {
			t.Errorf("%s: a failed listing: %q", op, code)
		}
		back.failing[old], back.memory = false, true
		if _, code := deleteOp(mc, op, "nowhere"); code != "unavailable" {
			t.Errorf("%s: an engine that cannot list: %q", op, code)
		}
	}
}

func TestSessionListSaysWhenItIsNotWhole(t *testing.T) {
	mc, back, live, _ := newDeletingMachine(t)
	second, err := mc.workspaces.Create("second", t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	back.sessions[live] = []backend.Session{{ID: "s1"}}
	list := func() (map[string]any, string) {
		res, operr := mc.Handle(context.Background(), "session.list", nil)
		if operr != nil {
			return nil, operr.Code
		}
		return res.(map[string]any), ""
	}
	if res, _ := list(); res["complete"] != nil {
		t.Errorf("a whole listing carries complete: %v", res)
	}
	back.cut[live] = true
	if res, _ := list(); res["complete"] != false {
		t.Errorf("cut: %v", res)
	}
	back.cut[live], back.failing[second.Path] = false, true
	res, _ := list()
	if res["complete"] != false || len(res["sessions"].([]backend.Session)) != 1 {
		t.Errorf("one workspace failed: %v", res)
	}
	back.failing[second.Path], back.memory = false, true
	if res, _ := list(); res["fromMemory"] != true || res["complete"] != nil {
		t.Errorf("an engine that cannot list: %v", res)
	}
	back.failing[live], back.failing[second.Path] = true, true
	if _, code := list(); code != "backend" {
		t.Errorf("every workspace failed: %q", code)
	}
}

// session_cleanup does not call a session deleted because the listing it works from
// (workspaces not archived) lacks it.
func TestCleanupDeletesASessionOfAnArchivedWorkspace(t *testing.T) {
	r := newCoordRig(t, nil)
	away, err := r.mc.workspaces.Create("away", t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	r.addSession(away, "away", "Away", "")
	r.markSpawned("away", "caller")
	if err := r.mc.workspaces.Archive(away.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.cleanup("caller", "away"); err != nil {
		t.Fatal(err)
	}
	if got := r.ops(); !reflect.DeepEqual(got, []string{"delete:away"}) {
		t.Fatalf("ops = %v, want the session really deleted", got)
	}
}

func TestADeletedSessionsAsksAreForgotten(t *testing.T) {
	mc, _, _, _ := newDeletingMachine(t)
	trackTestSession(t, mc, "s1")
	mc.mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{SessionID: "s1", Event: backend.Event{
		Kind: backend.EventQuestionAsked, QuestionRequestID: "q1",
	}})
	if _, code := deleteOp(mc, "session.delete", "s1"); code != "" {
		t.Fatalf("delete: %s", code)
	}
	if n := len(mc.mat.PendingQuestionRequests("s1")); n != 0 {
		t.Errorf("%d questions of a deleted session are still pending", n)
	}
}
