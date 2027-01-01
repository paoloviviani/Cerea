package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// session_cleanup (ADR 0129): an agent stops and deletes the sessions it
// started, and what they started in turn, so a finished delegation leaves
// nothing running or cluttering the person's list. Scope is the caller's own
// spawn tree, read from the persisted spawn markers: never the caller, never
// an ancestor, never a session another computer started, never anything the
// caller's line of spawns did not create. Inside the tree no card is raised
// (the ADR 0099 delegate rule); outside it there is no card that could
// approve it, only a refusal. The machine owner's local Deny of the agents
// class and the Plan word still refuse, through the same decision function.

// remoteKid is a session this machine's agent started on another computer
// (ADR 0121). The relay carries no cancel or delete (see cleanup), so the
// record exists only to name it in a cleanup's report.
type remoteKid struct {
	ComputerID string `json:"computerId"`
	Computer   string `json:"computer,omitempty"`
	SessionID  string `json:"sessionId"`
	Title      string `json:"title,omitempty"`
}

// noteRemoteKid records a session a spawner started on another computer.
func (at *agentTools) noteRemoteKid(spawner string, kid remoteKid) {
	rs := at.reports
	rs.mu.Lock()
	defer rs.mu.Unlock()
	for _, k := range rs.RemoteKids[spawner] {
		if k.ComputerID == kid.ComputerID && k.SessionID == kid.SessionID {
			return
		}
	}
	rs.RemoteKids[spawner] = append(rs.RemoteKids[spawner], kid)
	rs.saveLocked()
}

// spawnChildren maps each session to the sessions it spawned on this machine.
// A marker with ComputerID set was written for a session another computer
// started: its SessionID is a session there, so it is nobody's child here.
func spawnChildren(marks map[string]backend.SpawnedBy) map[string][]string {
	kids := map[string][]string{}
	for id, m := range marks {
		if m.ComputerID != "" || m.SessionID == "" {
			continue
		}
		kids[m.SessionID] = append(kids[m.SessionID], id)
	}
	for k := range kids {
		sort.Strings(kids[k])
	}
	return kids
}

// spawnPostOrder lists root's descendants depth-first, children before their
// parent, ending with root itself. root is a session below the caller; the
// caller is never reached (seed), and a session is visited once, so a marker
// cycle cannot loop or revisit.
func spawnPostOrder(kids map[string][]string, root string, seed ...string) []string {
	seen := map[string]bool{root: true}
	for _, s := range seed {
		seen[s] = true
	}
	var out []string
	var walk func(id string)
	walk = func(id string) {
		for _, c := range kids[id] {
			if seen[c] {
				continue
			}
			seen[c] = true
			walk(c)
		}
		out = append(out, id)
	}
	walk(root)
	return out
}

// inSpawnTree reports whether target sits strictly below caller through local
// spawn markers. Cycle-safe.
func (at *agentTools) inSpawnTree(caller, target string) bool {
	if caller == "" || target == "" || caller == target {
		return false
	}
	kids := spawnChildren(at.host.SpawnMarks())
	for _, id := range spawnPostOrder(kids, caller) {
		if id == target && id != caller {
			return true
		}
	}
	return false
}

// isSpawnAncestor reports whether target is one of caller's own spawners,
// near or far, following local markers (cycle-safe).
func isSpawnAncestor(marks map[string]backend.SpawnedBy, caller, target string) bool {
	seen := map[string]bool{caller: true}
	for id := caller; ; {
		m, ok := marks[id]
		if !ok || m.ComputerID != "" || m.SessionID == "" {
			return false
		}
		if m.SessionID == target {
			return true
		}
		if seen[m.SessionID] {
			return false
		}
		seen[m.SessionID] = true
		id = m.SessionID
	}
}

type cleanupOutcome struct {
	SessionID string `json:"sessionId"`
	Title     string `json:"title,omitempty"`
	// Stopped: a running turn was cancelled first.
	Stopped bool `json:"stopped,omitempty"`
	// Deleted: the session is gone (also when it already was).
	Deleted bool   `json:"deleted,omitempty"`
	Failed  string `json:"failed,omitempty"`
	// Skipped says why a session was left alone: one of its own spawns failed,
	// so deleting it would orphan that one.
	Skipped string `json:"skipped,omitempty"`
}

// cleanup implements session_cleanup; the second result is the target id for
// the audit row.
func (at *agentTools) cleanup(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	m, err := decodeObject(call.Args, "the arguments", "target", "cascade")
	if err != nil {
		return "", "", err
	}
	var target string
	if v, ok := m["target"]; ok && json.Unmarshal(v, &target) != nil {
		return "", "", refuse("target must be a string")
	}
	target = strings.TrimSpace(target)
	cascade := true
	if v, ok := m["cascade"]; ok && string(v) != "null" {
		if json.Unmarshal(v, &cascade) != nil {
			return "", "", refuse("cascade must be true or false")
		}
	}
	if target == "" {
		return "", "", refuse("target is required (a session id from session_list)")
	}
	// A session on another computer is outside what this tool can reach: the
	// relay has no cancel or delete (ADR 0129), and no card could approve one.
	if computerID, sessionID, remote := parseRemoteTarget(target); remote {
		return "", target, refuse("a session on another computer (%s:%s) cannot be cleaned up from here; clean it up there", computerID, sessionID)
	}
	caller := tc.session.ID
	if target == caller {
		return "", target, refuse("you cannot clean up yourself; end your turn and let the person or your spawner remove this session")
	}
	marks := at.host.SpawnMarks()
	if isSpawnAncestor(marks, caller, target) {
		return "", target, refuse("that session started you (or started one that did): only sessions you started, and what they started, can be cleaned up")
	}
	kids := spawnChildren(marks)
	order := spawnPostOrder(kids, target, caller)
	if !at.inSpawnTree(caller, target) {
		return "", target, refuse("that session is not in your spawn tree: only sessions you started with session_spawn or session_committee, and what they started, can be cleaned up")
	}
	// The one decision function, with the spawn tree as the delegate relation:
	// a machine Deny of the agents class and the Plan word refuse; the tree
	// frees the call. Anything that is not a plain allow is a refusal here,
	// never a card: a delete is not something a card is offered for.
	act, err := at.grantFor(ctx, tc, "session_cleanup", target)
	if err != nil {
		return "", target, err
	}
	if act != permrules.Allow {
		return "", target, refuse("session_cleanup runs only inside your own spawn tree and raises no approval card")
	}
	if !cascade && len(order) > 1 {
		return "", target, refuse("that session has %d session(s) it started: pass cascade:true to clean those up with it, or clean them up first", len(order)-1)
	}
	at.mc.audit.agentTool("session_cleanup", caller, target, "allow", "own spawn tree")

	// Track what the backend lists, so a galopin restarted since the spawns
	// still addresses them, and learn which are already gone.
	all, _, err := at.allSessions(ctx) // one not listed is checked below
	if err != nil {
		return "", target, err
	}
	byID := map[string]backend.Session{}
	for _, l := range all {
		byID[l.s.ID] = l.s
	}

	var outcomes []cleanupOutcome
	failedBelow := map[string]string{} // parent -> a child of it that failed
	// A deleted session is forgotten at once: the engine may give its id to the
	// next one while the rest of the tree is still being deleted.
	remoteOf := map[string][]remoteKid{}
	var closeNow, wake []string
	forget := func(id string) {
		// Read first: forgetting drops them.
		at.reports.mu.Lock()
		remoteOf[id] = at.reports.RemoteKids[id]
		at.reports.mu.Unlock()
		at.host.ForgetSpawnMarks(id)
		groups, askers := at.forgetSessions([]string{id})
		closeNow, wake = append(closeNow, groups...), append(wake, askers...)
	}
	for _, id := range order {
		o := cleanupOutcome{SessionID: id}
		s, listed := byID[id]
		o.Title = s.Title
		if o.Title == "" {
			o.Title = marks[id].Title
		}
		parent := marks[id].SessionID
		if child, bad := failedBelow[id]; bad {
			o.Skipped = fmt.Sprintf("not deleted: its session %s could not be cleaned up", child)
			outcomes = append(outcomes, o)
			failedBelow[parent] = id
			continue
		}
		if !listed {
			// Absence from this listing (non-archived workspaces, perhaps cut) is not
			// "deleted". Absence from a whole one of every workspace is: only the
			// bookkeeping is left. Otherwise it is deleted below, where the engine says.
			everywhere, complete := at.mc.listEverywhere(ctx)
			_, _, unresolved := at.mc.resolveSession(id)
			switch {
			case !everywhere[id] && complete:
				o.Deleted = true
				forget(id)
				outcomes = append(outcomes, o)
				continue
			case unresolved != nil:
				o.Failed = "could not tell whether it is still there"
				outcomes = append(outcomes, o)
				failedBelow[parent] = id
				continue
			}
		}
		// Held: the stop below is a step of the delete, not the person's.
		held := at.holdReport(id)
		status := s.Status
		if st, ok := at.mc.mat.Status(id); ok && st != "" {
			status = st
		}
		if status != "" && status != backend.StatusIdle {
			raw, _ := json.Marshal(map[string]string{"sessionId": id})
			if _, operr := at.mc.opSessionCancel(ctx, raw); operr != nil {
				at.releaseReport(id, held)
				o.Failed = "could not stop its running turn: " + operr.Message
				outcomes = append(outcomes, o)
				failedBelow[parent] = id
				continue
			}
			o.Stopped = true
		}
		raw, _ := json.Marshal(map[string]string{"sessionId": id})
		if _, operr := at.mc.opSessionDelete(ctx, raw); operr != nil {
			if o.Stopped {
				at.stoppedNotDeleted(id)
			}
			at.releaseReport(id, held)
			o.Failed = "could not delete it: " + operr.Message
			outcomes = append(outcomes, o)
			failedBelow[parent] = id
			continue
		}
		o.Deleted = true
		forget(id)
		outcomes = append(outcomes, o)
	}
	// Sessions this tree started on other computers: the relay cannot carry a
	// cancel or delete, so they are named, not skipped silently.
	var remote []remoteKid
	at.reports.mu.Lock()
	for _, id := range order {
		if kids, forgotten := remoteOf[id]; forgotten {
			remote = append(remote, kids...)
		} else {
			remote = append(remote, at.reports.RemoteKids[id]...)
		}
	}
	at.reports.mu.Unlock()
	for _, gid := range closeNow {
		at.closeGroup(gid, false)
	}
	// Now that the whole tree is gone: one of its own is not woken.
	for _, from := range wake {
		at.async(func() { at.flush(from) })
	}

	stopped, deleted, failed := 0, 0, 0
	for _, o := range outcomes {
		if o.Stopped {
			stopped++
		}
		if o.Deleted {
			deleted++
		}
		if o.Failed != "" || o.Skipped != "" {
			failed++
		}
	}
	res := map[string]any{"target": target, "sessions": outcomes, "stopped": stopped, "deleted": deleted, "failed": failed}
	if len(remote) > 0 {
		var notes []string
		for _, k := range remote {
			where := k.Computer
			if where == "" {
				where = "computer " + k.ComputerID
			}
			name := k.Title
			if name == "" {
				name = k.SessionID
			}
			notes = append(notes, fmt.Sprintf("on %s: %q (%s:%s) not cleaned up from here; clean it up there", where, name, k.ComputerID, k.SessionID))
		}
		res["remote"] = notes
	}
	at.mu.Lock()
	at.doneDetail = fmt.Sprintf("deleted %d, stopped %d, failed %d, remote %d", deleted, stopped, failed, len(remote))
	at.mu.Unlock()
	body, _ := json.Marshal(res)
	if failed > 0 {
		// The report is the answer either way; the audit row says it was not
		// whole. A refusal would hide which sessions did go.
		at.mu.Lock()
		at.doneDetail += " (incomplete)"
		at.mu.Unlock()
	}
	return string(body), target, nil
}

// holdReport keeps a delegate's turn from being reported while a user's delete
// of it runs, and returns its record (nil for no delegate).
func (at *agentTools) holdReport(id string) *delegateRec {
	rs := at.reports
	rs.mu.Lock()
	defer rs.mu.Unlock()
	rec := rs.Delegates[id]
	if rec != nil {
		rec.deleting = true
	}
	return rec
}

// releaseReport undoes holdReport after a delete that failed.
func (at *agentTools) releaseReport(id string, rec *delegateRec) {
	if rec == nil {
		return
	}
	rs := at.reports
	rs.mu.Lock()
	rec.deleting = false
	rs.mu.Unlock()
	if st, ok := at.mc.mat.Status(id); ok && st == backend.StatusIdle {
		at.async(func() { at.delegateIdle(id) }) // the turn ended meanwhile
	}
}

// forgetMark drops the spawn mark of a session the user deleted, so that it is
// not counted again or inherited by the next holder of its id. One with spawns
// of its own keeps it: their chain, depth and root go through it.
func (at *agentTools) forgetMark(id string) {
	marks := at.host.SpawnMarks()
	if _, ok := marks[id]; ok && len(spawnChildren(marks)[id]) == 0 {
		at.host.ForgetSpawnMarks(id)
	}
}

// forgetDeleted drops what is keyed by a session a user deleted or archived:
// the next session may get its id. What it has already reported, to a spawner
// or to a committee, is still delivered; a spawner still waiting for it is told.
func (at *agentTools) forgetDeleted(id string, rec *delegateRec) {
	gone := func(title string) string {
		return fmt.Sprintf("Delegate %s (session %s) was deleted before it finished: there is no report from it.", title, id)
	}
	rs := at.reports
	rs.mu.Lock()
	if cur := rs.Delegates[id]; cur != nil {
		rec = cur
	}
	rs.dropAsksFromLocked(func(from string) bool { return from == id })
	var asked []string
	if rec != nil {
		asked = rs.tellAskersLocked(id, rec, askDeleted)
	}
	var closeNow []string
	inGroup := false
	for gid, g := range rs.Groups {
		if g.Spawner == id {
			delete(rs.Groups, gid)
			continue
		}
		for _, m := range g.Members {
			if m.ID != id {
				continue
			}
			inGroup = true
			if _, answered := g.Results[id]; !answered {
				g.Results[id] = gone(m.Title)
				if g.complete() {
					closeNow = append(closeNow, gid)
				}
			}
		}
	}
	wake := ""
	if !inGroup && rec != nil && rec.Pending && !rec.NoReport {
		wake = rec.Spawner
		rs.Queue[wake] = append(rs.Queue[wake], reportItem{Kind: "error", Delegate: id, Title: rec.Title, Text: gone(rec.Title)})
	}
	delete(rs.Delegates, id)
	delete(rs.Queue, id)
	delete(rs.CancelNoted, id)
	delete(rs.Held, id)
	delete(rs.holds, id)
	delete(rs.retries, id)
	delete(rs.refused, id)
	delete(rs.cancelling, id)
	delete(rs.RemoteKids, id)
	for child, r := range rs.Delegates {
		if r.Spawner == id {
			rs.spawnerGoneLocked(child, r)
		}
	}
	rs.saveLocked()
	rs.mu.Unlock()
	for _, gid := range closeNow {
		at.async(func() { at.closeGroup(gid, false) })
	}
	at.recheckHeld() // what was deleted may have been all a delegate waited for
	if wake != "" {
		asked = append(asked, wake)
	}
	for _, from := range asked {
		at.async(func() { at.flush(from) })
	}
}

// forgetSessions drops what the delegate and report machinery holds for
// sessions that are gone: their delegate records, reports still queued from
// them or for them, committee seats and cancellation notes, so nothing is
// delivered to a spawner about, or to, a session that no longer exists. It is
// session_cleanup's; a user's delete is forgetDeleted. It returns the
// committees it completed, for the caller to close, and the sessions that are
// now told no answer will come, for the caller to flush.
func (at *agentTools) forgetSessions(ids []string) (closeNow, wake []string) {
	gone := map[string]bool{}
	for _, id := range ids {
		gone[id] = true
	}
	rs := at.reports
	rs.mu.Lock()
	rs.dropAsksFromLocked(func(from string) bool { return gone[from] })
	orphaned := map[string]*delegateRec{}
	for id := range gone {
		if rec := rs.Delegates[id]; rec != nil {
			orphaned[id] = rec
		}
		delete(rs.Delegates, id)
		delete(rs.Queue, id)
		delete(rs.CancelNoted, id)
		delete(rs.Held, id)
		delete(rs.holds, id)
		delete(rs.retries, id)
		delete(rs.cancelling, id)
		delete(rs.RemoteKids, id)
	}
	for spawner, items := range rs.Queue {
		kept := items[:0]
		for _, it := range items {
			// an answer already given is for someone who is still there
			if !gone[it.Delegate] || it.Answer {
				kept = append(kept, it)
			}
		}
		if len(kept) == 0 {
			delete(rs.Queue, spawner)
		} else {
			rs.Queue[spawner] = kept
		}
	}
	// after the filter above, which drops what is from a gone session
	for id, rec := range orphaned {
		wake = append(wake, rs.tellAskersLocked(id, rec, askDeleted)...)
	}
	for gid, g := range rs.Groups {
		members := g.Members[:0]
		for _, m := range g.Members {
			if gone[m.ID] {
				delete(g.Results, m.ID)
				continue
			}
			members = append(members, m)
		}
		g.Members = members
		switch {
		case gone[g.Spawner] || (len(members) == 0 && g.Sealed):
			delete(rs.Groups, gid)
		case g.complete():
			closeNow = append(closeNow, gid)
		}
	}
	rs.saveLocked()
	rs.mu.Unlock()
	return closeNow, wake
}
