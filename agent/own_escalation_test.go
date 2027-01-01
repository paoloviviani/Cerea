package main

// A turn asked of an agent on the user's own setup by a session that is not on
// one is a person's to allow (ADR 0180).

import (
	"context"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

func ownRig(t *testing.T, own string) (*coordRig, *coordBackend) {
	t.Helper()
	r, other := twoAgentRig(t)
	r.mc.agents.status[own].setup = setupOwn
	// everything that does not escalate goes through without a card
	r.cb.sel["caller"] = permrules.Selector{Mode: permrules.Allow}
	return r, other
}

func markedCard(t *testing.T, asks []backend.PermissionRequest, tool string) {
	t.Helper()
	if len(asks) != 1 || asks[0].Tool != tool || asks[0].Metadata["ownSetup"] != true || !strings.Contains(asks[0].Title, ownSetupNote) {
		t.Fatalf("asks = %+v, want one %s card saying %q", asks, tool, ownSetupNote)
	}
}

func TestASpawnOntoAnOwnSetupAgentIsACard(t *testing.T) {
	r, _ := ownRig(t, engineGoose)
	if _, err := spawnElsewhere(r); err != nil {
		t.Fatal(err)
	}
	markedCard(t, r.asks(), "session_spawn")
	if r.asks()[0].Metadata["escalates"] != true {
		t.Errorf("metadata = %v", r.asks()[0].Metadata)
	}
}

func TestAMessageToAnOwnSetupAgentIsACard(t *testing.T) {
	r, other := ownRig(t, engineGoose)
	w := r.mc.workspaces.List(false)[0]
	s := backend.Session{ID: "theirs", Title: "Theirs", Status: backend.StatusIdle, CreatedAt: time.Now()}
	other.mu.Lock()
	other.sessions[s.ID], other.dirs[s.ID] = s, w.Path
	other.mu.Unlock()
	r.mc.mat.SetSource(s.ID, otherAgent{other}.ID())
	r.mc.trackSession(w, s)
	if _, err := r.call("caller", "session_send", map[string]any{"target": "theirs", "text": "go"}); err != nil {
		t.Fatal(err)
	}
	markedCard(t, r.asks(), "session_send")
}

// Between two agents on the same setup nothing changes.
func TestNoCardForTheCallersOwnSetup(t *testing.T) {
	r, _ := ownRig(t, engineGoose)
	r.mc.agents.status[engineOpencode].setup = setupOwn
	if _, err := spawnElsewhere(r); err != nil {
		t.Fatal(err)
	}
	if len(r.asks()) != 0 {
		t.Errorf("asks = %+v", r.asks())
	}
}

// A new schedule runs on the default agent.
func TestAScheduleForAnOwnSetupAgentIsACard(t *testing.T) {
	f := scheduleFacts{tool: "schedule_create", ceiling: permrules.Allow, grant: permrules.Allow}
	if got, _ := decideSchedule(f); got != scheduleAuto {
		t.Fatalf("without it: %v", got)
	}
	f.ownSetup = true
	if got, _ := decideSchedule(f); got != scheduleAsk {
		t.Errorf("for an agent on the user's settings: %v, want a card", got)
	}
}

// The approval model may not answer such a card.
func TestTheApprovalModelNeverAllowsAnOwnSetupTurn(t *testing.T) {
	mc, _, _ := classMachine(t, nil)
	ctx := context.Background()
	mc.mat.ApplyBackendEvent(ctx, backend.BackendEvent{WorkspaceDir: "/x", SessionID: "s1", Event: backend.Event{
		Kind: backend.EventPermissionAsked, Request: &backend.PermissionRequest{
			ID: "gp_1", SessionID: "s1", Tool: "session_spawn", Metadata: map[string]any{"ownSetup": true},
		},
	}})
	if _, operr := mc.opPermissionReply(ctx, replyArgs(t, "gp_1", "once", map[string]any{"kind": "review-model", "modelId": "m"})); operr == nil || operr.Code != "invalid" {
		t.Errorf("the model's reply: %v, want invalid", operr)
	}
}
