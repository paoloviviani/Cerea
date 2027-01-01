package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// ownModes is the coordination rig's backend as an engine with modes of its own,
// neither "plan" nor "build" (goose).
type ownModes struct {
	*coordBackend
	failPermission bool
	setModes       []string
}

func (b *ownModes) LacksMode(ctx context.Context, dir, _, id string) (bool, error) {
	modes, err := b.Modes(ctx, dir)
	return !slices.ContainsFunc(modes, func(m backend.Mode) bool { return m.ID == id }), err
}
func (b *ownModes) SafeMode() string { return "approve" }
func (b *ownModes) Restricts(mode string) bool {
	return mode != "" && mode != "build" && mode != "approve"
}
func (b *ownModes) SetMode(_ context.Context, _, id, mode string) (backend.Session, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.setModes = append(b.setModes, mode)
	s := b.sessions[id]
	s.ModeID = mode
	b.sessions[id] = s
	return s, nil
}
func (b *ownModes) SetPermissionMode(ctx context.Context, dir, id string, m permrules.Action) error {
	if b.failPermission {
		return errors.New("injected")
	}
	return b.coordBackend.SetPermissionMode(ctx, dir, id, m)
}

func ownModesRig(t *testing.T) (*coordRig, *ownModes) {
	t.Helper()
	r := newCoordRig(t, nil)
	b := &ownModes{coordBackend: r.cb}
	r.cb.modes = []backend.Mode{{ID: "approve"}, {ID: "chat"}}
	r.mc.useBack(b)
	return r, b
}

func sessionOf(t *testing.T, res any) backend.Session {
	t.Helper()
	m, _ := res.(map[string]any)
	s, ok := m["session"].(backend.Session)
	if !ok {
		t.Fatalf("result = %#v", res)
	}
	return s
}

func TestPlanOnAnEngineWithoutAPlanMode(t *testing.T) {
	r, b := ownModesRig(t)
	res, oe := coordHandle(r, "session.create", map[string]any{"workspaceId": r.w1.ID, "modeId": "plan"})
	if oe != nil {
		t.Fatal(oe)
	}
	s := sessionOf(t, res)
	if s.PermissionMode != "deny" {
		t.Errorf("permissionMode = %q", s.PermissionMode)
	}

	setMode := func(mode string) backend.Session {
		t.Helper()
		res, oe := coordHandle(r, "session.setMode", map[string]any{"sessionId": s.ID, "modeId": mode})
		if oe != nil {
			t.Fatal(oe)
		}
		return sessionOf(t, res)
	}
	if got := setMode("build"); got.PermissionMode != "ask" {
		t.Errorf("build from Plan: %q", got.PermissionMode)
	}
	if got := setMode("plan"); got.PermissionMode != "deny" || len(b.setModes) != 0 {
		t.Errorf("plan: %q, engine modes set %v", got.PermissionMode, b.setModes)
	}
	// build never loosens past Ask, and leaves a looser word alone
	_ = b.SetPermissionMode(context.Background(), "", s.ID, permrules.Allow)
	if got := setMode("build"); got.PermissionMode != "allow" {
		t.Errorf("build from Allow: %q", got.PermissionMode)
	}
	// an engine mode that is not the safe one is left for it
	setMode("chat")
	if got := setMode("build"); got.ModeID != "approve" {
		t.Errorf("build from chat: mode %q", got.ModeID)
	}
}

func TestPlanThatCannotBeSetCreatesNoSession(t *testing.T) {
	r, b := ownModesRig(t)
	b.failPermission = true
	before := len(r.cb.sessions)
	if _, oe := coordHandle(r, "session.create", map[string]any{"workspaceId": r.w1.ID, "modeId": "plan"}); oe == nil {
		t.Fatal("a session that is not on Plan was returned")
	}
	if len(r.cb.sessions) != before {
		t.Errorf("the session was left behind: %v", r.cb.sessions)
	}
}

func TestSpawnPlanAndBuildWithoutThoseModes(t *testing.T) {
	spawn := func(t *testing.T, r *coordRig, mode string) string {
		t.Helper()
		out, err := r.call("caller", "session_spawn", map[string]any{"title": "w", "prompt": "p", "mode": mode})
		if err != nil {
			t.Fatal(err)
		}
		var res map[string]any
		_ = json.Unmarshal([]byte(out), &res)
		return res["sessionId"].(string)
	}
	for _, c := range []struct {
		caller permrules.Action
		mode   string
		want   permrules.Action
	}{
		{permrules.Ask, "plan", permrules.Deny},
		{permrules.Allow, "plan", permrules.Deny},
		{permrules.Allow, "build", permrules.Allow},
		{permrules.Ask, "build", permrules.Ask},
	} {
		r, b := ownModesRig(t)
		_ = b.SetPermissionMode(context.Background(), "", "caller", c.caller)
		child := spawn(t, r, c.mode)
		if got := b.PermissionMode(child); got != c.want {
			t.Errorf("caller %s, mode %s: child %s, want %s", c.caller, c.mode, got, c.want)
		}
		if asks := r.asks(); len(asks) == 1 && asks[0].Metadata["escalates"] != nil {
			t.Errorf("caller %s, mode %s: an escalation: %v", c.caller, c.mode, asks[0].Metadata)
		}
		if c.caller == permrules.Allow && len(r.asks()) != 0 {
			t.Errorf("mode %s from Allow raised a card", c.mode)
		}
	}
}

// The spawn tool may itself be refused to a caller on Plan; whatever it does,
// no child is looser than its caller.
func TestSpawnBuildFromPlanIsNeverLooser(t *testing.T) {
	r, b := ownModesRig(t)
	_ = b.SetPermissionMode(context.Background(), "", "caller", permrules.Deny)
	before := len(r.cb.created)
	out, err := r.call("caller", "session_spawn", map[string]any{"title": "w", "prompt": "p", "mode": "build"})
	if len(r.cb.created) == before {
		t.Logf("refused on Plan: %v", err)
		return
	}
	var res map[string]any
	_ = json.Unmarshal([]byte(out), &res)
	if got := b.PermissionMode(res["sessionId"].(string)); got != permrules.Deny {
		t.Errorf("child of a Plan caller is %s", got)
	}
}

func TestRelayedSpawnWithoutThoseModes(t *testing.T) {
	for mode, want := range map[string]permrules.Action{"plan": permrules.Deny, "build": permrules.Ask, "": permrules.Ask} {
		r, b := ownModesRig(t)
		args := map[string]any{"workspaceId": r.w1.ID, "prompt": "p", "mode": mode, "hop": 1, "from": fromFor("remote_s1"), "relayId": "r1"}
		out, oe := coordHandle(r, "coord.spawn", args)
		if oe != nil {
			t.Fatalf("mode %q: %v", mode, oe)
		}
		if got := b.PermissionMode(out.(coordSpawnResult).SessionID); got != want {
			t.Errorf("mode %q: %s, want %s", mode, got, want)
		}
	}
}

// forking is ownModes that can fork.
type forking struct{ *ownModes }

func (b *forking) Capabilities() backend.Capabilities { return backend.Capabilities{Fork: true} }
func (b *forking) Fork(ctx context.Context, dir, _, _, title string) (backend.Session, error) {
	return b.CreateSession(ctx, dir, backend.CreateSessionOptions{Title: title})
}

func TestForkOfAPlanSessionIsOnPlan(t *testing.T) {
	r, own := ownModesRig(t)
	b := &forking{own}
	r.mc.useBack(b)
	_ = b.SetPermissionMode(context.Background(), "", "caller", permrules.Deny)
	res, oe := coordHandle(r, "session.fork", map[string]any{"sessionId": "caller"})
	if oe != nil {
		t.Fatal(oe)
	}
	if s := sessionOf(t, res); s.PermissionMode != "deny" {
		t.Errorf("fork is %q", s.PermissionMode)
	}
}

// planningEngine is an engine with a plan mode: a session gets it only when took says so.
type planningEngine struct {
	*ownModes
	took bool
}

func (b *planningEngine) CreateSession(ctx context.Context, dir string, o backend.CreateSessionOptions) (backend.Session, error) {
	s, err := b.ownModes.CreateSession(ctx, dir, o)
	if b.took && err == nil {
		b.mu.Lock()
		s.ModeID = o.ModeID
		b.sessions[s.ID] = s
		b.mu.Unlock()
	}
	return s, err
}

func TestAnEngineThatDidNotTakeItsPlanModeIsHeld(t *testing.T) {
	for _, took := range []bool{false, true} {
		rig := func() (*coordRig, *planningEngine) {
			r, own := ownModesRig(t)
			r.cb.modes = []backend.Mode{{ID: "approve"}, {ID: "plan"}}
			b := &planningEngine{own, took}
			r.mc.useBack(b)
			_ = b.SetPermissionMode(context.Background(), "", "caller", permrules.Allow)
			return r, b
		}
		want := permrules.Deny
		if took {
			want = permrules.Ask // nothing of galopin's: the engine holds it
		}

		r, b := rig()
		res, oe := coordHandle(r, "session.create", map[string]any{"workspaceId": r.w1.ID, "modeId": "plan"})
		if oe != nil {
			t.Fatal(oe)
		}
		s := sessionOf(t, res)
		if got := b.PermissionMode(s.ID); (got == permrules.Deny) == took {
			t.Errorf("took %v: create left %s", took, got)
		}

		// a caller on Allow: the child must not get its word back
		r, b = rig()
		out, err := r.call("caller", "session_spawn", map[string]any{"title": "w", "prompt": "p", "mode": "plan"})
		if err != nil {
			t.Fatal(err)
		}
		var spawned map[string]any
		_ = json.Unmarshal([]byte(out), &spawned)
		child := spawned["sessionId"].(string)
		if took {
			want = permrules.Allow
		}
		if got := b.PermissionMode(child); got != want || spawned["permissionMode"] != string(want) {
			t.Errorf("took %v: spawn left %s, said %v", took, got, spawned["permissionMode"])
		}

		r, b = rig()
		got, oe := coordHandle(r, "coord.spawn", map[string]any{"workspaceId": r.w1.ID, "prompt": "p", "mode": "plan", "hop": 1, "from": fromFor("remote_s1"), "relayId": "r1"})
		if oe != nil {
			t.Fatal(oe)
		}
		want = permrules.Deny
		if took {
			want = permrules.Ask
		}
		if word := b.PermissionMode(got.(coordSpawnResult).SessionID); word != want {
			t.Errorf("took %v: relayed spawn left %s", took, word)
		}
	}
}
