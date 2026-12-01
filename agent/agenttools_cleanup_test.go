package main

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// session_cleanup (ADR 0129): an agent stops and deletes the sessions in its
// own spawn tree, and nothing else.

type cleanupResult struct {
	Target   string `json:"target"`
	Sessions []struct {
		SessionID string `json:"sessionId"`
		Stopped   bool   `json:"stopped"`
		Deleted   bool   `json:"deleted"`
		Failed    string `json:"failed"`
		Skipped   string `json:"skipped"`
	} `json:"sessions"`
	Stopped, Deleted, Failed int
	Remote                   []string `json:"remote"`
}

func (r *coordRig) cleanup(from, target string, extra ...map[string]any) (cleanupResult, string, error) {
	r.t.Helper()
	args := map[string]any{"target": target}
	for _, e := range extra {
		for k, v := range e {
			args[k] = v
		}
	}
	out, err := r.call(from, "session_cleanup", args)
	var res cleanupResult
	if err == nil {
		if jerr := json.Unmarshal([]byte(out), &res); jerr != nil {
			r.t.Fatalf("result %q: %v", out, jerr)
		}
	}
	return res, out, err
}

func (r *coordRig) ops() []string {
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	return append([]string(nil), r.cb.ops...)
}

func (r *coordRig) setStatus(id string, st backend.SessionStatus) {
	r.t.Helper()
	dir, _, _ := r.mc.resolveSession(id)
	r.mc.mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{WorkspaceDir: dir, SessionID: id, Event: backend.Event{Kind: backend.EventStatus, Status: st}})
}

func (r *coordRig) exists(id string) bool {
	r.cb.mu.Lock()
	defer r.cb.mu.Unlock()
	_, ok := r.cb.sessions[id]
	return ok
}

// tree: caller -> kid -> grand, caller -> kid2.
func cleanupTree(t *testing.T, opt any) *coordRig {
	r := newCoordRig(t, opt)
	r.addSession(r.w1, "kid", "Kid", "")
	r.addSession(r.w1, "grand", "Grand", "")
	r.addSession(r.w1, "kid2", "Kid 2", "")
	r.markSpawned("kid", "caller")
	r.markSpawned("grand", "kid")
	r.markSpawned("kid2", "caller")
	return r
}

func TestCleanupDeletesADirectDelegateWithNoCard(t *testing.T) {
	r := newCoordRig(t, nil) // the caller is on Ask
	r.markSpawned("peer", "caller")
	res, _, err := r.cleanup("caller", "peer")
	if err != nil {
		t.Fatal(err)
	}
	if res.Deleted != 1 || res.Failed != 0 || len(res.Sessions) != 1 || !res.Sessions[0].Deleted {
		t.Fatalf("result = %+v", res)
	}
	if got := r.ops(); !reflect.DeepEqual(got, []string{"delete:peer"}) {
		t.Fatalf("ops = %v (an idle session needs no cancel)", got)
	}
	if a := r.asks(); len(a) != 0 {
		t.Fatalf("a cleanup inside the tree raised %d card(s): %+v", len(a), a)
	}
	rows := r.audit()
	var allow, done bool
	for _, row := range rows {
		if row["tool"] == "session_cleanup" && row["decision"] == "allow" && row["to"] == "peer" {
			allow = true
		}
		if row["tool"] == "session_cleanup" && row["decision"] == "done" {
			done = true
		}
	}
	if !allow || !done {
		t.Fatalf("audit rows missing (allow %v, done %v): %+v", allow, done, rows)
	}
}

func TestCleanupCascadesLeavesFirstAndTargetLast(t *testing.T) {
	r := cleanupTree(t, nil)
	res, _, err := r.cleanup("caller", "kid")
	if err != nil {
		t.Fatal(err)
	}
	if got := r.ops(); !reflect.DeepEqual(got, []string{"delete:grand", "delete:kid"}) {
		t.Fatalf("ops = %v, want the grandchild before its parent", got)
	}
	if res.Deleted != 2 {
		t.Fatalf("result = %+v", res)
	}
	if !r.exists("kid2") {
		t.Fatal("a sibling of the target was deleted")
	}
	// The whole tree at once: every leaf before its parent.
	r2 := cleanupTree(t, nil)
	r2.addSession(r2.w1, "grand2", "Grand 2", "")
	r2.markSpawned("grand2", "kid")
	if _, _, err := r2.cleanup("caller", "kid"); err != nil {
		t.Fatal(err)
	}
	ops := r2.ops()
	if len(ops) != 3 || ops[2] != "delete:kid" {
		t.Fatalf("ops = %v, want kid last", ops)
	}
}

func TestCleanupCancelsARunningTurnBeforeDeleting(t *testing.T) {
	r := cleanupTree(t, nil)
	r.setStatus("grand", backend.StatusBusy)
	res, _, err := r.cleanup("caller", "kid")
	if err != nil {
		t.Fatal(err)
	}
	if got := r.ops(); !reflect.DeepEqual(got, []string{"cancel:grand", "delete:grand", "delete:kid"}) {
		t.Fatalf("ops = %v, want the running turn cancelled first", got)
	}
	if res.Stopped != 1 {
		t.Fatalf("result = %+v", res)
	}
}

func TestCleanupDropsAStoppedDelegatesReport(t *testing.T) {
	// A cancelled turn ends as an idle status; that must not queue a report to
	// the spawner about a session that is about to be gone.
	r := newCoordRig(t, nil)
	r.markSpawned("peer", "caller")
	r.mc.agentTools.registerDelegate("peer", "caller", r.w1.Path, "Peer", true)
	r.setStatus("peer", backend.StatusBusy)
	if _, _, err := r.cleanup("caller", "peer"); err != nil {
		t.Fatal(err)
	}
	r.setStatus("peer", backend.StatusIdle)
	if n := r.mc.agentTools.queuedFor("caller"); n != 0 {
		t.Fatalf("%d report(s) queued for the spawner from a deleted delegate", n)
	}
}

func TestCleanupRefusesWhatIsNotInTheCallersSpawnTree(t *testing.T) {
	r := newCoordRig(t, nil)
	r.addSession(r.w1, "boss", "Boss", "")
	r.addSession(r.w1, "grandboss", "Grandboss", "")
	r.addSession(r.w1, "theirs", "Theirs", "")
	r.addSession(r.w1, "abroad", "Abroad", "")
	r.markSpawned("caller", "boss")    // boss spawned the caller
	r.markSpawned("boss", "grandboss") // and grandboss spawned boss
	r.markSpawned("theirs", "peer")    // peer's spawn: a sibling's, not the caller's
	r.cb.mu.Lock()                     // a session another computer started, whose
	s := r.cb.sessions["abroad"]       // remote spawner happens to carry the caller's id
	s.SpawnedBy = &backend.SpawnedBy{SessionID: "caller", ComputerID: remoteComputer}
	r.cb.sessions["abroad"] = s
	r.cb.mu.Unlock()
	for _, c := range []struct{ name, target, want string }{
		{"itself", "caller", "yourself"},
		{"its parent", "boss", "started you"},
		{"an ancestor", "grandboss", "started you"},
		{"a sibling's spawn", "theirs", "not in your spawn tree"},
		{"an unrelated session", "peer", "not in your spawn tree"},
		{"a session in another workspace", "other", "not in your spawn tree"},
		{"a session another computer started", "abroad", "not in your spawn tree"},
		{"an unknown id", "nope", "not in your spawn tree"},
		{"a session on another computer", remoteTarget, "another computer"},
		{"nothing", "", "target is required"},
	} {
		_, _, err := r.cleanup("caller", c.target)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: err = %v, want a refusal containing %q", c.name, err, c.want)
		}
	}
	if ops := r.ops(); len(ops) != 0 {
		t.Fatalf("a refused cleanup touched sessions: %v", ops)
	}
	if a := r.asks(); len(a) != 0 {
		t.Fatalf("a refusal raised a card that could approve it: %+v", a)
	}
}

func TestCleanupRefusedUnderTheMachinesAgentsDeny(t *testing.T) {
	r := cleanupTree(t, withDeny("agents"))
	_, _, err := r.cleanup("caller", "kid")
	refusedWith(t, err, "refused")
	if ops := r.ops(); len(ops) != 0 {
		t.Fatalf("ops = %v", ops)
	}
}

func TestCleanupRefusedInPlan(t *testing.T) {
	r := cleanupTree(t, nil)
	r.cb.mu.Lock()
	r.cb.sel["caller"] = permrules.Selector{Mode: permrules.Deny}
	r.cb.mu.Unlock()
	// Plan treats a spawn the same way: refused, delegate or not.
	_, _, spawnErr := r.call2("caller", "session_spawn", map[string]any{"title": "t", "prompt": "p"})
	_, _, err := r.cleanup("caller", "kid")
	if spawnErr == nil || err == nil || err.Error() != spawnErr.Error() {
		t.Fatalf("cleanup in Plan: %v; spawn in Plan: %v (they must refuse alike)", err, spawnErr)
	}
	if ops := r.ops(); len(ops) != 0 {
		t.Fatalf("ops = %v", ops)
	}
}

func (r *coordRig) call2(from, tool string, args map[string]any) (string, string, error) {
	out, err := r.call(from, tool, args)
	return out, "", err
}

func TestCleanupRunsWithoutACardOnEveryWord(t *testing.T) {
	for name, sel := range map[string]permrules.Selector{
		"Ask":   {Mode: permrules.Ask},
		"Allow": {Mode: permrules.Allow},
		"Auto":  {Mode: permrules.Ask, Auto: true, AutoClasses: map[string]string{}},
	} {
		r := cleanupTree(t, nil)
		r.cb.mu.Lock()
		r.cb.sel["caller"] = sel
		r.cb.mu.Unlock()
		if _, _, err := r.cleanup("caller", "kid"); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if a := r.asks(); len(a) != 0 {
			t.Fatalf("%s: cards = %+v", name, a)
		}
	}
	// A scheduled or unattended run is an ordinary session with the same word.
	// A delegate cleans up its own spawns too.
	r := cleanupTree(t, nil)
	if _, _, err := r.cleanup("kid", "grand"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.cleanup("kid", "kid2"); err == nil {
		t.Fatal("a delegate cleaned up its spawner's other delegate")
	}
}

func TestCleanupForgetsMarkersAndPendingReports(t *testing.T) {
	r := cleanupTree(t, nil)
	at := r.mc.agentTools
	at.registerDelegate("kid", "caller", r.w1.Path, "Kid", true)
	at.registerDelegate("grand", "kid", r.w1.Path, "Grand", true)
	at.registerDelegate("kid2", "caller", r.w1.Path, "Kid 2", true)
	at.reports.mu.Lock()
	at.reports.Queue["caller"] = []reportItem{
		{Kind: "report", Delegate: "grand", Text: "from the deleted grandchild"},
		{Kind: "report", Delegate: "kid2", Text: "from a session that stays"},
	}
	at.reports.Queue["kid"] = []reportItem{{Kind: "report", Delegate: "grand", Text: "for a deleted spawner"}}
	at.reports.Groups["g1"] = &groupRec{Spawner: "caller", Title: "c", Sealed: true,
		Members: []groupMember{{ID: "kid"}, {ID: "kid2"}}, Results: map[string]string{"kid": "answer"}}
	at.reports.mu.Unlock()

	if _, _, err := r.cleanup("caller", "kid"); err != nil {
		t.Fatal(err)
	}
	marks := r.cb.SpawnMarks()
	if _, ok := marks["kid"]; ok {
		t.Errorf("marker of kid survived: %+v", marks)
	}
	if _, ok := marks["grand"]; ok {
		t.Errorf("marker of grand survived: %+v", marks)
	}
	if _, ok := marks["kid2"]; !ok {
		t.Errorf("marker of a session that stays was removed: %+v", marks)
	}
	if got := r.cb.forgotten; !reflect.DeepEqual(got, []string{"grand", "kid"}) {
		t.Errorf("forgotten = %v", got)
	}
	at.reports.mu.Lock()
	defer at.reports.mu.Unlock()
	if at.reports.Delegates["kid"] != nil || at.reports.Delegates["grand"] != nil || at.reports.Delegates["kid2"] == nil {
		t.Errorf("delegate records = %+v", at.reports.Delegates)
	}
	if q := at.reports.Queue["caller"]; len(q) != 1 || q[0].Delegate != "kid2" {
		t.Errorf("queue for the spawner = %+v, want only the surviving session's report", q)
	}
	if _, ok := at.reports.Queue["kid"]; ok {
		t.Errorf("queue for a deleted session survived: %+v", at.reports.Queue)
	}
	g := at.reports.Groups["g1"]
	if g == nil || len(g.Members) != 1 || g.Members[0].ID != "kid2" || len(g.Results) != 0 {
		t.Errorf("committee = %+v, want only kid2 and no answer of the deleted member", g)
	}
}

func TestCleanupReportsAFailureInTheMiddleAndSpareTheParent(t *testing.T) {
	r := cleanupTree(t, nil)
	r.addSession(r.w1, "grand2", "Grand 2", "")
	r.markSpawned("grand2", "kid")
	r.cb.failDelete = map[string]bool{"grand": true}
	res, _, err := r.cleanup("caller", "kid")
	if err != nil {
		t.Fatal(err)
	}
	// grand2 went; grand failed; kid (its parent) is not deleted, since that
	// would orphan grand; the report says so.
	if got := r.ops(); !reflect.DeepEqual(got, []string{"delete:grand2"}) {
		t.Fatalf("ops = %v", got)
	}
	if res.Deleted != 1 || res.Failed != 2 {
		t.Fatalf("result = %+v", res)
	}
	byID := map[string]string{}
	for _, s := range res.Sessions {
		byID[s.SessionID] = s.Failed + s.Skipped
	}
	if !strings.Contains(byID["grand"], "could not delete") || !strings.Contains(byID["kid"], "grand") {
		t.Fatalf("report = %+v", byID)
	}
	if !r.exists("kid") || !r.exists("grand") {
		t.Fatal("a session whose cleanup failed, or its parent, is gone")
	}
	// Markers of what did go are removed; the rest still link the tree, so a
	// retry reaches it.
	marks := r.cb.SpawnMarks()
	if _, ok := marks["grand2"]; ok {
		t.Error("marker of the deleted grand2 survived")
	}
	if marks["grand"].SessionID != "kid" || marks["kid"].SessionID != "caller" {
		t.Errorf("marks = %+v", marks)
	}
	r.cb.failDelete = nil
	if res, _, err := r.cleanup("caller", "kid"); err != nil || res.Deleted != 2 {
		t.Fatalf("retry: %v %+v", err, res)
	}
}

func TestCleanupDoesNotDeleteWhatItCouldNotStop(t *testing.T) {
	r := cleanupTree(t, nil)
	r.setStatus("grand", backend.StatusBusy)
	r.cb.failCancel = map[string]bool{"grand": true}
	res, _, err := r.cleanup("caller", "kid")
	if err != nil {
		t.Fatal(err)
	}
	if got := r.ops(); len(got) != 0 {
		t.Fatalf("ops = %v: a running session whose stop failed was deleted", got)
	}
	if res.Failed != 2 || !strings.Contains(res.Sessions[0].Failed, "stop") {
		t.Fatalf("result = %+v", res)
	}
}

func TestCleanupWithoutCascadeRefusesASessionThatHasKids(t *testing.T) {
	r := cleanupTree(t, nil)
	_, _, err := r.cleanup("caller", "kid", map[string]any{"cascade": false})
	refusedWith(t, err, "cascade:true")
	if ops := r.ops(); len(ops) != 0 {
		t.Fatalf("ops = %v", ops)
	}
	if _, _, err := r.cleanup("caller", "kid2", map[string]any{"cascade": false}); err != nil {
		t.Fatalf("a leaf without cascade: %v", err)
	}
	_, _, err = r.call2("caller", "session_cleanup", map[string]any{"target": "kid", "cascade": "yes"})
	refusedWith(t, err, "true or false")
}

func TestCleanupToleratesASessionAlreadyDeleted(t *testing.T) {
	r := cleanupTree(t, nil)
	r.cb.mu.Lock()
	delete(r.cb.sessions, "grand") // a person deleted it; its marker lingered
	r.cb.staleMarks = map[string]backend.SpawnedBy{"grand": {SessionID: "kid"}}
	r.cb.mu.Unlock()
	res, _, err := r.cleanup("caller", "kid")
	if err != nil || res.Deleted != 2 || res.Failed != 0 {
		t.Fatalf("%v %+v", err, res)
	}
	if got := r.ops(); !reflect.DeepEqual(got, []string{"delete:kid"}) {
		t.Fatalf("ops = %v", got)
	}
	if !contains(r.cb.forgotten, "grand") {
		t.Errorf("forgotten = %v: the lingering marker stayed", r.cb.forgotten)
	}
}

func TestSpawnPostOrderIsCycleSafe(t *testing.T) {
	kids := map[string][]string{"r": {"a"}, "a": {"b"}, "b": {"a", "r"}}
	got := spawnPostOrder(kids, "a", "r")
	if !reflect.DeepEqual(got, []string{"b", "a"}) {
		t.Fatalf("post-order = %v", got)
	}
	// The caller is never reached, even when a cycle leads back to it.
	for _, id := range got {
		if id == "r" {
			t.Fatal("the walk reached the caller")
		}
	}
	// A cycle through the caller: every member is an ancestor, so all refused.
	r := newCoordRig(t, nil)
	r.addSession(r.w1, "x", "X", "")
	r.addSession(r.w1, "y", "Y", "")
	r.markSpawned("x", "caller")
	r.markSpawned("y", "x")
	r.markSpawned("caller", "y")
	for _, target := range []string{"x", "y"} {
		_, _, err := r.cleanup("caller", target)
		refusedWith(t, err, "started you")
	}
	if len(r.ops()) != 0 {
		t.Fatalf("ops = %v", r.ops())
	}
}

// Remote children (ADR 0121, ADR 0129): the relay carries no cancel or delete,
// so a cleanup names them and never reaches out, and never skips them silently.
func TestCleanupNamesChildrenOnOtherComputersAndDoesNotRelayAnything(t *testing.T) {
	r, fc := relayRig(t, permrules.Ask)
	r.markSpawned("peer", "caller")
	// The delegate starts a session on the other computer (a card, answered once).
	if _, err := r.call("peer", "session_spawn", map[string]any{"title": "Docs", "prompt": "write docs", "computer": remoteComputer, "workspaceId": remoteWS}); err != nil {
		t.Fatal(err)
	}
	before := len(fc.ops())
	res, out, err := r.cleanup("caller", "peer")
	if err != nil {
		t.Fatal(err)
	}
	if res.Deleted != 1 || len(res.Remote) != 1 {
		t.Fatalf("result = %s", out)
	}
	for _, want := range []string{"on Laptop", "Docs", remoteComputer + ":ses_new", "not cleaned up from here; clean it up there"} {
		if !strings.Contains(res.Remote[0], want) {
			t.Errorf("remote note %q lacks %q", res.Remote[0], want)
		}
	}
	if after := len(fc.ops()); after != before {
		t.Errorf("cleanup made %d relayed call(s): %v", after-before, fc.ops())
	}
	// The record is spent once reported, and survives a restart until then.
	if n := len(r.mc.agentTools.reports.RemoteKids); n != 0 {
		t.Errorf("remote kids still recorded: %+v", r.mc.agentTools.reports.RemoteKids)
	}
}

func TestRemoteChildrenSurviveARestartUntilReported(t *testing.T) {
	r, _ := relayRig(t, permrules.Ask)
	if _, err := r.call("caller", "session_spawn", map[string]any{"title": "Docs", "prompt": "p", "computer": remoteComputer, "workspaceId": remoteWS}); err != nil {
		t.Fatal(err)
	}
	r2 := newAgentTools(r.mc, r.cb)
	r2.attachState(r.stateDir)
	got := r2.reports.RemoteKids["caller"]
	if len(got) != 1 || got[0].SessionID != "ses_new" || got[0].Computer != "Laptop" {
		t.Fatalf("recorded = %+v", got)
	}
}

// The tool is on both routes the model can reach it by, with the same name.
func TestCleanupToolIsOfferedOnBothRoutes(t *testing.T) {
	found := false
	for _, tool := range mcpTools {
		found = found || tool.Name == "session_cleanup"
	}
	if !found {
		t.Fatal("the MCP route does not offer session_cleanup")
	}
}
