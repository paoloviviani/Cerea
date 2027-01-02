package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"galopin/internal/backend"
	"galopin/internal/decide"
	"galopin/internal/link"
	"galopin/internal/permrules"
	"galopin/internal/policy"
)

// The machine's half of the permission pass-through (PROTOCOL.md §6
// "Permissions"): what is decided here rather than in opencode or the
// materializer — the Deny / Ask / Allow selector and the exceptions a person
// makes with "always allow", what the panel may read of the rules, the one
// thing it may withdraw (an exception), and what a tightened policy sets in
// motion.

// ruleHost is the permission surface of the session's backend, when it has one.
func (mc *machine) ruleHost(sessionID string) (backend.RuleHost, bool) {
	rh, ok := mc.backFor(sessionID).(backend.RuleHost)
	return rh, ok
}

// decidePolicy is the machine's half of every decision: the ceiling, its own
// rules and its safe directories, read live (they only ever tighten).
func (mc *machine) decidePolicy(rh backend.RuleHost) decide.Policy {
	layers := mc.live.Layers
	if mc.layersFn != nil {
		layers = mc.layersFn
	}
	l := layers()
	deny := map[decide.Class]bool{}
	for _, d := range l.Deny {
		if c, err := decide.ParseDeny(d); err == nil {
			deny[c] = true
		}
	}
	return decide.Policy{Deny: deny, SafeDirs: l.SafeDirs, PlanDirs: rh.PlanDirs(), Protected: mc.protected}
}

// rootState is the ROOT session's selector, which every ask from the root and
// from its subagents is decided by.
func (mc *machine) rootState(rh backend.RuleHost, sessionID string) decide.State {
	root := mc.mat.RootOf(sessionID)
	st := decide.State{Mode: rh.PermissionMode(root), Exceptions: rh.Exceptions(root)}
	if ah, ok := mc.backFor(root).(backend.AutoHost); ok {
		if m, auto := ah.AutoClasses(root); auto {
			st.Auto, st.AutoRun, st.SecretRules = true, decide.AutoRunSet(m), decide.AutoSecretRules(m)
		}
	}
	return st
}

// relayedByRule says whether Cerea's rule may answer the card of a relayed call
// (ADR 0121): this computer's own state has to agree that the calling root runs
// it, on Allow or on Auto with its agents class running.
func (mc *machine) relayedByRule(sessionID string, req backend.PermissionRequest) bool {
	if relayed, _ := req.Metadata["relay"].(bool); !relayed || !strings.HasPrefix(req.ID, "gp_") {
		return false
	}
	rh, ok := mc.ruleHost(sessionID)
	if !ok || !mc.pol.RelayedCoordinationAllowed() || mc.decidePolicy(rh).Deny[decide.ClassAgents] {
		return false
	}
	st := mc.rootState(rh, sessionID)
	if st.Mode == permrules.Deny {
		return false
	}
	if st.Auto {
		return st.AutoRun[decide.ClassAgents]
	}
	return st.Mode == permrules.Allow
}

// secretRulesRun says whether Cerea's rule may answer an outside-access card
// because Secret rules would have run it: this computer decides the same ask
// again with its session on them, and only an ask that is outside access and
// nothing else, with no secret found, passes. The session has to be on Auto.
func (mc *machine) secretRulesRun(sessionID string, req backend.PermissionRequest) bool {
	if strings.HasPrefix(req.ID, "gp_") || req.Class != string(decide.ClassOutside) || req.SecretKey != "" {
		return false
	}
	rh, ok := mc.ruleHost(sessionID)
	if !ok {
		return false
	}
	dir, _, operr := mc.resolveSession(sessionID)
	if operr != nil {
		return false
	}
	st := mc.rootState(rh, sessionID)
	if !st.Auto || st.Mode == permrules.Deny {
		return false
	}
	st.SecretRules = true
	run := map[decide.Class]bool{decide.ClassOutside: true}
	for c, v := range st.AutoRun {
		run[c] = v || run[c]
	}
	st.AutoRun = run
	dr := mc.askRequest(dir, req)
	if dr.Key == "bash" {
		return false
	}
	res := decide.Decide(mc.decidePolicy(rh), st, dr)
	return res.Verdict == decide.Once && res.Class == decide.ClassOutside && res.Leak == nil
}

// decideAsk is the one decision for an ask the backend raised (ADR 0097).
// galopin's own gp_ asks were already decided before they were raised, so
// they are a card unless the root is on Plan, or on Allow, which never asks. The
// one exception is a relayed call to another computer (metadata.relay): Cerea
// holds the ticket the call needs and answers the card itself where the user's
// permissions allow it (ADR 0121), so an answer from here would only make the
// call fail.
func (mc *machine) decideAsk(rh backend.RuleHost, dir string, req backend.PermissionRequest) decide.Result {
	st := mc.rootState(rh, req.SessionID)
	if strings.HasPrefix(req.ID, "gp_") {
		if st.Mode == permrules.Deny {
			return decide.Result{Verdict: decide.Reject, Step: "plan", Reason: decide.PlanReason}
		}
		if _, relayed := req.Metadata["relay"]; st.Mode == permrules.Allow && !st.Auto && !relayed {
			return decide.Result{Verdict: decide.Once, Step: "allow"}
		}
		return decide.Result{Verdict: decide.Card, Step: "gp"}
	}
	if x, ok := mc.backFor(req.SessionID).(interface {
		PlanExit(backend.PermissionRequest) bool
	}); ok && st.Mode == permrules.Deny && x.PlanExit(req) {
		return decide.Result{Verdict: decide.Card, Step: "plan-exit"}
	}
	policy, ask := mc.decidePolicy(rh), mc.askRequest(dir, req)
	if own, ok := mc.backFor(req.SessionID).(interface{ OwnPlan(string) string }); ok &&
		slices.ContainsFunc(ask.Patterns, func(p string) bool { return strings.Contains(p, "plans") }) {
		policy.OwnPlan = own.OwnPlan(req.SessionID)
	}
	res := decide.Decide(policy, st, ask)
	if o, ok := mc.backFor(req.SessionID).(interface {
		OwnAskUser(backend.PermissionRequest) bool
	}); ok && o.OwnAskUser(req) && res.Step != "floor" && res.Step != "deny" && res.Step != "secret-value" {
		// galopin's own question tool changes nothing: the card it raises is the interaction,
		// so it runs in every mode, Plan included. The floor, the machine's deny list and a
		// secret's value in its arguments were decided above and stand.
		return decide.Result{Verdict: decide.Once, Step: "ask_user", Category: res.Category, Class: res.Class}
	}
	return res
}

// askRequest is an ask normalised for the decision function: the permission key
// and patterns (the backend's own reading of them, when it has one) and, for a
// command, the agent's full command line, which names what really runs.
func (mc *machine) askRequest(dir string, req backend.PermissionRequest) decide.Request {
	key, patterns := req.Tool, req.Patterns
	if n, ok := mc.backFor(req.SessionID).(backend.AskNormalizer); ok {
		key, patterns = n.NormalizeAsk(req)
	}
	dr := decide.Request{Key: key, Patterns: patterns, Workspace: dir}
	if m, _ := req.Metadata["acp"].(map[string]any); m != nil && key == "edit" {
		dr.Removes = m["kind"] == "delete" || m["kind"] == "move"
	}
	if key == "bash" {
		dr.Command = askCommand(req.Metadata)
		dr.Workdir = askWorkdir(req.Metadata)
	} else if len(req.Metadata) > 0 {
		dr.Args = metadataText(req.Metadata)
	}
	return dr
}

// askCommand is the full command text an ask's metadata carries: opencode's
// `command`, or the ACP adapter's own.
func askCommand(meta map[string]any) string {
	if c, _ := meta["command"].(string); c != "" {
		return c
	}
	if m, _ := meta["acp"].(map[string]any); m != nil {
		if c, _ := m["command"].(string); c != "" {
			return c
		}
	}
	return ""
}

// askWorkdir is the directory a bash call asked to run in, "" when it named none.
func askWorkdir(meta map[string]any) string {
	for _, k := range []string{"workdir", "cwd", "workingDirectory"} {
		if s, _ := meta[k].(string); s != "" {
			return s
		}
	}
	if m, _ := meta["acp"].(map[string]any); m != nil {
		if s, _ := m["workdir"].(string); s != "" {
			return s
		}
	}
	return ""
}

// cardFinding is the class a card is stamped with and the secret found in its
// call. On a root on Secret rules they are what Decide found: its outgoing check
// counts a credential store on an outbound line, reads a computed word narrowly,
// and a credential store that is only read is no secrets ask. Otherwise they are
// ClassOf and the value guard.
func (mc *machine) cardFinding(rh backend.RuleHost, req backend.PermissionRequest, pol decide.Policy, dr decide.Request) (decide.Class, *decide.SecretLeak) {
	if st := mc.rootState(rh, req.SessionID); st.SecretRules {
		res := decide.Decide(pol, st, dr)
		return res.Class, res.Leak
	}
	return decide.ClassOf(pol, dr), pol.Protected.SecretValueLeak(dr)
}

// askClass is the permission class a card carries (PROTOCOL.md §7): galopin's
// own gp_ asks are the agents class; any other is classified by the one
// function.
func (mc *machine) askClass(dir string, req backend.PermissionRequest) (string, bool, bool) {
	if strings.HasPrefix(req.ID, "gp_") {
		// A connector's tool, and the gateway tools (transcribe, extract_document), are the tools class (ADR 0108); every other gp_ ask
		// is galopin's coordination, the agents class.
		if req.Tool == "connector_call" || isGatewayTool(req.Tool) {
			return string(decide.ClassTools), false, false
		}
		return string(decide.ClassAgents), false, false
	}
	rh, ok := mc.ruleHost(req.SessionID)
	if !ok {
		return "", false, false
	}
	dr := mc.askRequest(dir, req)
	pol := mc.decidePolicy(rh)
	class, leak := mc.cardFinding(rh, req, pol, dr)
	// a call in which a secret was found is never a plain read
	if leak != nil {
		return string(class), false, false
	}
	// the read-only marks (ADR 0107 amendment), computed from the command text and folder
	readOnly, outsideListing := pol.Reading(dr)
	return string(class), readOnly, outsideListing
}

// askLeak is the key and file of the local secret the secret check found in an
// ask's call (C73), "" when it found none. Names only.
func (mc *machine) askLeak(dir string, req backend.PermissionRequest) (string, string) {
	if strings.HasPrefix(req.ID, "gp_") {
		return req.SecretKey, req.SecretFile // set where galopin raised it
	}
	rh, ok := mc.ruleHost(req.SessionID)
	if !ok {
		return "", ""
	}
	if _, leak := mc.cardFinding(rh, req, mc.decidePolicy(rh), mc.askRequest(dir, req)); leak != nil {
		return leak.Key, leak.File
	}
	return "", ""
}

// metadataText is the string values of an ask's metadata (a tool call's
// arguments), joined, for the secret-value check. Bounded; never logged.
func metadataText(meta map[string]any) string {
	var b strings.Builder
	var walk func(v any, depth int)
	walk = func(v any, depth int) {
		if b.Len() > 1<<20 || depth > 100 {
			return
		}
		switch x := v.(type) {
		case string:
			b.WriteString(x)
			b.WriteByte('\n')
		case json.RawMessage:
			b.Write(x)
			b.WriteByte('\n')
		case map[string]any:
			for k, e := range x {
				walk(k, depth+1)
				walk(e, depth+1)
			}
		case []any:
			for _, e := range x {
				walk(e, depth+1)
			}
		case float64:
			b.WriteString(strconv.FormatFloat(x, 'f', -1, 64))
			b.WriteByte('\n')
		}
	}
	walk(meta, 0)
	return b.String()
}

// installPermissions wires what runs on its own: every permission ask is
// decided by the one function before any card is shown. reject and once are
// answered here (from a goroutine: the filter runs inside event application
// and must not do I/O) and the ask is consumed — never materialised, so no
// client sees it; card lets it through to the person.
func (mc *machine) installPermissions() {
	ruled := false
	for _, b := range mc.backs() {
		ruled = mc.wirePermissions(b) || ruled
	}
	if !ruled {
		return
	}
	mc.mat.OnAskStamp(mc.askClass)
	mc.mat.OnAskLeak(mc.askLeak)
	mc.mat.OnAskFilter(func(dir string, req backend.PermissionRequest) bool {
		rh, ok := mc.ruleHost(req.SessionID)
		if !ok {
			return false
		}
		// A session whose place in the tree is not known yet would resolve to
		// itself and read Ask: the ask is held while its record is read, then
		// decided by the root's word (permissions_tree.go).
		if !mc.mat.TreeKnown(req.SessionID) {
			mc.mat.HoldAsk(req.ID, req.SessionID)
			go mc.decideHeldAsk(dir, req)
			return true
		}
		res := mc.decideAsk(rh, dir, req)
		if res.Verdict == decide.Card {
			return false
		}
		go mc.answerAsk(dir, req, res)
		return true
	})
}

// wirePermissions follows one backend's process: whatever it held in memory
// dies with it, however it ended. The asks it was waiting on are gone, and a
// card for one would answer into nothing. A session's exceptions are not among
// what dies: they are galopin's own, kept in its overlay. False when the backend
// has no permission rules.
func (mc *machine) wirePermissions(b backend.Backend) bool {
	rh, ok := b.(backend.RuleHost)
	if ok {
		id := b.ID()
		rh.OnProcessStart(func() { mc.mat.WithdrawPendingOf(id) })
	}
	if f, ok := b.(interface {
		OnPlanFollowed(func(string, permrules.Action))
	}); ok {
		f.OnPlanFollowed(func(session string, mode permrules.Action) { mc.audit.permissionMode(session, string(mode)) })
	}
	return ok
}

// answerAsk sends a decided ask's reply, audited as a galopin answer. The ask
// was never materialised, so there is no card to withdraw.
func (mc *machine) answerAsk(dir string, req backend.PermissionRequest, res decide.Result) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	d, msg, sent := backend.DecisionOnce, "", ""
	if res.Verdict == decide.Reject {
		d, msg = backend.DecisionReject, res.Reason
		sent = backend.PolicyRefusalNote(res.Reason)
	}
	if err := mc.backFor(req.SessionID).ReplyPermission(ctx, dir, req.SessionID, req.ID, d, sent); err != nil {
		if !backend.IsNotFound(err) && !errors.Is(err, backend.ErrPermissionGone) {
			logf("permissions: could not answer ask %s (%s): %v", req.ID, d, err)
		}
		return
	}
	if mc.audit != nil {
		mc.audit.permission(req.SessionID, req.ID, req.Tool, string(d), "galopin", false, msg)
	}
}

// answerPending decides what an agent still holds when galopin starts: an ask
// raised while galopin was down stayed pending (the agent waits with no
// timeout), and a card for it is shown or it is answered like a live one.
func (mc *machine) answerPending(ctx context.Context) {
	for _, b := range mc.backs() {
		mc.answerPendingOf(ctx, b)
	}
}

func (mc *machine) answerPendingOf(ctx context.Context, b backend.Backend) {
	rh, ok := b.(backend.RuleHost)
	if !ok {
		return
	}
	pending, err := rh.PendingAsks(ctx)
	if err != nil {
		logf("permissions: could not list the asks %s still holds: %v", b.ID(), err)
		return
	}
	for _, req := range pending {
		dir, ok := mc.mat.WorkspaceDir(req.SessionID)
		if !ok || dir == "" {
			continue
		}
		if res := mc.decideAsk(rh, dir, req); res.Verdict != decide.Card {
			mc.answerAsk(dir, req, res)
		}
	}
}

// capDecision lowers an "always" that could never take effect: on a class the
// owner denied locally, or on a loop alert, it is answered "once" and nothing is
// stored. tool is the ask's permission key.
func (mc *machine) capDecision(tool string, d backend.Decision) (backend.Decision, bool) {
	if d != backend.DecisionAlways {
		return d, false
	}
	if c, ok := decide.KeyClass(tool); ok && (c == decide.ClassLoop || mc.live.Permission().Denied(c)) {
		return backend.DecisionOnce, true // a loop alert is never an "always"
	}
	return d, false
}

// humanAlwaysOverAsk reports whether a human's "always" on this ask stands
// although its class is a credential one (see decide.AskAlwaysOK).
func (mc *machine) humanAlwaysOverAsk(rh backend.RuleHost, dir string, req backend.PermissionRequest) bool {
	if strings.HasPrefix(req.ID, "gp_") {
		return false
	}
	return decide.AskAlwaysOK(mc.decidePolicy(rh), mc.askRequest(dir, req))
}

// askedRequest is a pending ask the machine holds, nil when it holds none by
// that id.
func (mc *machine) askedRequest(sessionID, requestID string) *backend.PermissionRequest {
	for _, req := range mc.mat.PendingPermissionRequests(sessionID) {
		if req.ID == requestID {
			r := req
			return &r
		}
	}
	return nil
}

type ruleView struct {
	Permission string `json:"permission"`
	Pattern    string `json:"pattern"`
	Action     string `json:"action"`
	// Source says whose the rule is: "default" (opencode's built-ins and each
	// built-in agent's rules), "file" (the opencode.json enroll wrote), "floor"
	// (galopin's own agent-level ask defaults), "machine" (this machine's own
	// rules, which beat the file), "cerea" (what a person set on this session)
	// or "ceiling" (the cap, last).
	Source string `json:"source"`
}

// opPermissionRules answers permission.rules: the rules in force for a session,
// each tagged with its source, the selector's mode, and the exceptions (as
// savedApprovals). A read of live state; nothing here writes anything. Re-read it
// after session.setPermissionMode or an "always allow": it is how a person finds
// out what a change came to.
func (mc *machine) opPermissionRules(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(args, &a); err != nil || a.SessionID == "" {
		return nil, opErrf("invalid", "permission.rules needs a sessionId")
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	rh, ok := mc.ruleHost(a.SessionID)
	if !ok {
		return nil, opErrf("unsupported", "this backend has no permission rules to show")
	}
	layers, err := rh.AgentRules(ctx, dir, a.SessionID)
	if err != nil {
		return nil, backendErr(err)
	}
	rules := make([]ruleView, 0, len(layers.Rules))
	for _, r := range layers.Rules {
		rules = append(rules, ruleView{r.Permission, r.Pattern, string(r.Action), r.Source})
	}
	ceiling := mc.live.Layers().Ceiling
	max := map[string]string{}
	for _, k := range ceiling.Keys() {
		max[k] = string(ceiling.Of(k))
	}
	return map[string]any{
		"agent": layers.Agent, "mode": layers.Mode, "rules": rules,
		"savedApprovals": mc.exceptionViews(rh, a.SessionID), "ceiling": max,
		// The machine's safe external directories, as a person reads them
		// (home-relative entries shortened). Optional on the wire: a galopin
		// older than the field omits it, and the panel shows no line.
		"safeDirs": orEmptyStrings(policy.DisplaySafeDirs(mc.live.Layers().SafeDirs)),
	}, nil
}

// exceptionViews is the root's exceptions as permission.rules lists them. They
// belong to the ROOT session, so a subagent's view shows its root's, under the
// root's id.
func (mc *machine) exceptionViews(rh backend.RuleHost, sessionID string) []backend.SavedApproval {
	root := mc.mat.RootOf(sessionID)
	out := []backend.SavedApproval{}
	for _, e := range rh.Exceptions(root) {
		out = append(out, backend.SavedApproval{
			ID: e.ID, SessionID: root, Permission: e.Permission, Patterns: e.Patterns,
			Removable: true, GrantedAt: e.GrantedAt,
		})
	}
	return out
}

// opSessionSetPermissionMode answers session.setPermissionMode {sessionId,
// mode}: the Deny / Ask / Allow selector, which covers the whole session until
// it is changed. An unknown session is `not_found`, a mode that is not one of
// the three words `invalid`, and a subagent `invalid` too: it has no selector
// of its own and follows its root. The change reaches the root and every
// subagent under it, including ones already running. A Deny takes effect at
// once: every ask from a Deny root is rejected before any card, even mid-turn,
// and asks already showing for the root and its subagents are rejected at once
// with the Deny message (their cards resolve like any answered ask). Any other change applies from the session's NEXT turn:
// opencode takes a session's rules when a turn starts, and nothing here stops,
// cancels or withdraws a turn that is running. The answer is `{}`; read
// the mode back from the session. Audited as permission.mode.
func (mc *machine) opSessionSetPermissionMode(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		Mode      string `json:"mode"`
		// AutoClasses present (even {}) makes the session Auto (mode ask);
		// read as raw JSON so that a map of the wrong shape fails closed.
		AutoClasses json.RawMessage `json:"autoClasses"`
		// OnlyIfAuto with a map changes it only on a session still on Auto.
		OnlyIfAuto bool `json:"onlyIfAuto"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	if a.Mode == "plan" {
		// Plan is the selector's first word; "deny" is its wire spelling.
		a.Mode = "deny"
	}
	mode := permrules.Action(a.Mode)
	if !mode.Valid() {
		return nil, opErrf("invalid", "mode must be deny (Plan), ask or allow, got %q", a.Mode)
	}
	if mc.mat.RootOf(a.SessionID) != a.SessionID {
		return nil, opErrf("invalid", "a subagent follows its root: set the mode on session %s", mc.mat.RootOf(a.SessionID))
	}
	rh, ok := mc.ruleHost(a.SessionID)
	if !ok {
		return nil, opErrf("unsupported", "this backend has no permission selector")
	}
	auto := len(a.AutoClasses) > 0 && string(a.AutoClasses) != "null"
	if auto && mode != permrules.Ask {
		return nil, opErrf("invalid", "autoClasses goes with mode ask (Auto), got %q", a.Mode)
	}
	if a.OnlyIfAuto && !auto {
		return nil, opErrf("invalid", "onlyIfAuto goes with autoClasses")
	}
	if auto {
		ah, ok := mc.backFor(a.SessionID).(backend.AutoHost)
		if !ok {
			return nil, opErrf("unsupported", "this backend has no Auto selector")
		}
		classes := sanitizeAutoClasses(a.AutoClasses)
		if a.OnlyIfAuto {
			applied, err := ah.RefreshAuto(ctx, dir, a.SessionID, classes)
			if err != nil {
				return nil, backendErr(err)
			}
			if !applied {
				return map[string]any{}, nil
			}
		} else if err := ah.SetAuto(ctx, dir, a.SessionID, classes); err != nil {
			return nil, backendErr(err)
		}
		mc.audit.permissionMode(a.SessionID, "auto")
		return map[string]any{}, nil
	}
	if err := rh.SetPermissionMode(ctx, dir, a.SessionID, mode); err != nil {
		return nil, backendErr(err)
	}
	mc.audit.permissionMode(a.SessionID, string(mode))
	if mode == permrules.Deny {
		// A Plan chosen while asks are showing must not leave cards that
		// answer into the old word: every ask the materializer still holds
		// for the root and its subagents that Plan refuses is rejected at once.
		mc.rejectTreePending(dir, a.SessionID)
	}
	return map[string]any{}, nil
}

// rejectTreePending decides again every permission ask the materializer still
// holds for root and its subagents and rejects the ones the new word refuses
// (asks that are still a card stay one: switching to Plan never approves
// anything). The reply releases the tool call waiting in the agent; the card
// is then withdrawn and the materializer drops its own copy.
func (mc *machine) rejectTreePending(dir, root string) {
	rh, ok := mc.ruleHost(root)
	if !ok {
		return
	}
	for _, id := range mc.mat.TrackedIDs() {
		if mc.mat.RootOf(id) != root {
			continue
		}
		for _, req := range mc.mat.PendingPermissionRequests(id) {
			if res := mc.decideAsk(rh, dir, req); res.Verdict == decide.Reject {
				mc.answerAsk(dir, req, res)
				mc.mat.WithdrawPermission(req.SessionID, req.ID)
			}
		}
	}
}

// opSessionGrantCoordination answers session.grantCoordination {sessionId,
// keys}. DEPRECATED and a no-op: the per-session Coordination switches are
// gone (coordination follows the session's word and, on Auto, its map's
// agents class), so nothing is recorded and no decision reads a grant. It is
// still accepted, with the same validation and errors as before, so a Cerea
// from before the change that calls it (a schedule's run, an old sheet) is not
// broken; the answer is `{keys}`, the normalised keys it was given. Audited
// with outcome "ignored".
func (mc *machine) opSessionGrantCoordination(_ context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string    `json:"sessionId"`
		Keys      *[]string `json:"keys"`
	}
	if err := json.Unmarshal(args, &a); err != nil || a.SessionID == "" || a.Keys == nil {
		return nil, opErrf("invalid", "session.grantCoordination needs a sessionId and keys (an empty list clears the grant)")
	}
	keys, bad, ok := permrules.NormalizeCoordination(*a.Keys)
	if !ok {
		mc.audit.coordinationGrant(a.SessionID, *a.Keys, "invalid")
		return nil, opErrf("invalid", "%q cannot be granted: only %s are accepted", bad, strings.Join(permrules.CoordinationKeys, ", "))
	}
	if _, _, operr := mc.resolveSession(a.SessionID); operr != nil {
		mc.audit.coordinationGrant(a.SessionID, keys, "not_found")
		return nil, operr
	}
	mc.audit.coordinationGrant(a.SessionID, keys, "ignored")
	return map[string]any{"keys": orEmptyStrings(keys)}, nil
}

// opPermissionSavedRemove answers permission.saved.remove {sessionId, id}:
// withdraw one exception from the session's root, after which the rules are
// applied again to the root and every subagent under it and the command asks
// again. An id the root does not hold is `not_found`. Audited without patterns.
func (mc *machine) opPermissionSavedRemove(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		ID        string `json:"id"`
	}
	if err := json.Unmarshal(args, &a); err != nil || a.ID == "" || a.SessionID == "" {
		return nil, opErrf("invalid", "permission.saved.remove needs a sessionId and an id")
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	rh, ok := mc.ruleHost(a.SessionID)
	if !ok {
		return nil, opErrf("unsupported", "this backend has no exceptions")
	}
	found, err := rh.RemoveException(ctx, dir, mc.mat.RootOf(a.SessionID), a.ID)
	if !found {
		if err != nil {
			return nil, backendErr(err)
		}
		return nil, notFound("saved approval")
	}
	if err != nil {
		return nil, backendErr(err)
	}
	mc.audit.permissionSavedRemove(a.SessionID, a.ID)
	return map[string]any{}, nil
}

// newExceptionID mints an exception's id.
func newExceptionID() string {
	raw := make([]byte, 6)
	_, _ = rand.Read(raw)
	return "ex_" + hex.EncodeToString(raw)
}

// grantException records the "always allow" a person gave on an ask as an
// exception on its ROOT session: the permission and the patterns opencode said
// the approval would cover (its `always`, else the ask's own). The caller has
// checked the ceiling does not cap the key.
func (mc *machine) grantException(ctx context.Context, rh backend.RuleHost, dir, sessionID string, asked *backend.PermissionRequest, overAsk bool) (stored bool, note string, err error) {
	key, askPatterns := asked.Tool, asked.Patterns
	n, normalized := mc.backFor(sessionID).(backend.AskNormalizer)
	if normalized {
		key, askPatterns = n.NormalizeAsk(*asked)
	}
	patterns, note := alwaysPatterns(dir, key, askPatterns, asked)
	if normalized && len(patterns) > 0 {
		switch {
		case key == "edit" || key == "read":
			// The next ask carries the same absolute paths, which a workspace-relative
			// pattern would not match.
			patterns = append([]string(nil), askPatterns...)
		case strings.HasPrefix(key, "acp_"):
			// One key for every tool of an unknown kind: an exception would cover them all.
			patterns, note = nil, noAlwaysScope
		case key == "bash" && askCommand(asked.Metadata) == "":
			// Only paths: they would be stored as commands that may run.
			patterns, note = nil, noAlwaysScope
		}
	}
	if len(patterns) > 0 {
		// Nothing is stored that would not answer the same ask again.
		pol, dr := mc.decidePolicy(rh), mc.askRequest(dir, *asked)
		e := permrules.Exception{Permission: key, Patterns: patterns}
		switch {
		case dr.Removes:
			patterns, note = nil, noAlwaysRemoval
		case pol.Unexceptable(dr), (key == "bash" || normalized && key == "edit") && !pol.Covers(e, dr):
			patterns, note = nil, noAlwaysScope
		}
	}
	if len(patterns) == 0 {
		return false, note, nil
	}
	_, err = rh.AddException(ctx, dir, mc.mat.RootOf(sessionID), permrules.Exception{
		// The key the decision function matches, not the engine's name for the tool.
		ID: newExceptionID(), Permission: key, Patterns: patterns,
		GrantedAt: time.Now().UTC().Format(time.RFC3339), OverAsk: overAsk,
	})
	return err == nil, "", err
}

// noAlwaysScope is the audit note when an "always" could not be scoped.
const noAlwaysScope = "always-not-stored: no concrete scope"

// noAlwaysRemoval is the audit note for an "always" on a delete or a move.
const noAlwaysRemoval = "always-not-stored: a delete or move asks every time"

// alwaysPatterns is what an "always" on this ask may cover. opencode proposes
// its own (`*` for an edit), which is never trusted as it stands:
//   - edit and read (a .env): the concrete file(s) of the ask, exactly (the
//     ask's metadata filepath / files, else its own patterns), workspace-relative;
//     none usable -> nothing is stored.
//   - external_directory: the directory (an absolute pattern naming one).
//   - bash: the exact full line of the ask, else its commands (none with a `*`);
//     opencode's proposed prefix (`git *`) is not used (audit L4).
//   - webfetch, websearch, codesearch: the same, falling back to the exact ask.
//   - everything else (agents, MCP tools): opencode's own, else the ask's, else
//     `*` (the key already names the tool).
func alwaysPatterns(dir, key string, askPatterns []string, asked *backend.PermissionRequest) ([]string, string) {
	proposed := asked.Always
	switch key {
	case "edit", "read":
		var out []string
		seen := map[string]bool{}
		add := func(p string) {
			if p = scopedPath(dir, p); p != "" && !seen[p] {
				seen[p] = true
				out = append(out, p)
			}
		}
		meta := metaPaths(asked.Metadata)
		for _, p := range meta {
			add(p)
		}
		for _, p := range askPatterns {
			add(p)
		}
		// A path that could not be made concrete (a glob, a symlink out of the
		// workspace) spoils the whole ask: one bad file must not widen a patch.
		for _, p := range append(append([]string(nil), meta...), askPatterns...) {
			if scopedPath(dir, p) == "" {
				return nil, noAlwaysScope
			}
		}
		if len(out) == 0 {
			return nil, noAlwaysScope
		}
		return out, ""
	case "external_directory":
		for _, set := range [][]string{proposed, askPatterns} {
			if ok := dirPatterns(set); len(ok) > 0 {
				return ok, ""
			}
		}
		for _, p := range metaPaths(asked.Metadata) {
			if filepath.IsAbs(p) {
				d := filepath.Clean(filepath.Dir(p))
				if d != "/" {
					return []string{d + "/*"}, ""
				}
			}
		}
		return nil, noAlwaysScope
	case "bash":
		// The exact command of the ask, never opencode's prefix (`git *` would
		// cover `git push --force`): the full line when the ask carries it (the
		// patterns leave out `cd` and split a compound line), else the patterns.
		// A text that holds a `*` cannot be stored exactly: nothing is.
		if line := strings.TrimSpace(askCommand(asked.Metadata)); line != "" {
			askPatterns = []string{line}
		}
		var exact []string
		for _, p := range askPatterns {
			if p == "" || strings.Contains(p, "*") {
				return nil, noAlwaysScope
			}
			exact = append(exact, p)
		}
		if len(exact) == 0 {
			return nil, noAlwaysScope
		}
		return exact, ""
	case "webfetch", "websearch", "codesearch":
		var keep []string
		for _, p := range proposed {
			if !permrules.Overbroad(p) {
				keep = append(keep, p)
			}
		}
		if len(keep) > 0 && len(keep) == len(proposed) {
			return keep, ""
		}
		var exact []string
		for _, p := range askPatterns {
			if p == "" || strings.Contains(p, "*") {
				return nil, noAlwaysScope
			}
			exact = append(exact, p)
		}
		if len(exact) == 0 {
			return nil, noAlwaysScope
		}
		return exact, ""
	}
	if len(proposed) == 0 {
		proposed = askPatterns
	}
	if len(proposed) == 0 {
		proposed = []string{"*"}
	}
	return append([]string(nil), proposed...), ""
}

// dirPatterns keeps the absolute directory patterns of an external_directory
// ask that name a directory below the root.
func dirPatterns(ps []string) []string {
	var out []string
	for _, p := range ps {
		base := strings.TrimRight(strings.TrimSuffix(strings.TrimSuffix(p, "*"), "/"), "/")
		if !filepath.IsAbs(p) || permrules.Overbroad(p) || base == "" || strings.ContainsAny(base, "*?") {
			return nil
		}
		out = append(out, p)
	}
	return out
}

// metaPaths reads the file path(s) an ask's metadata names: `files` (a patch:
// each with filePath or relativePath), else `filepath`.
func metaPaths(md map[string]any) []string {
	var out []string
	switch fs := md["files"].(type) {
	case []any:
		for _, f := range fs {
			switch v := f.(type) {
			case map[string]any:
				p, _ := v["filePath"].(string)
				if p == "" {
					p, _ = v["relativePath"].(string)
				}
				if p != "" {
					out = append(out, p)
				}
			case string:
				out = append(out, v)
			}
		}
	case []string:
		out = append(out, fs...)
	}
	if len(out) == 0 {
		if p, _ := md["filepath"].(string); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// scopedPath is the exact pattern for one file: workspace-relative when it is
// inside the workspace (lexically, as decide.Classify reads it), absolute
// otherwise. "" when it cannot be an exact pattern: empty, a glob, a path that
// leaves the workspace through "..", or one that exists and resolves through a
// symlink to somewhere outside the workspace.
func scopedPath(dir, p string) string {
	if p == "" || strings.ContainsAny(p, "*?") {
		return ""
	}
	abs := p
	if !filepath.IsAbs(p) {
		abs = filepath.Join(dir, p)
	}
	abs = filepath.Clean(abs)
	rel, err := filepath.Rel(dir, abs)
	if err != nil || rel == ".." || strings.HasPrefix(rel, "../") {
		if !filepath.IsAbs(p) {
			return ""
		}
		return abs
	}
	if rel == "." {
		return ""
	}
	realDir, err1 := evalExisting(dir)
	realAbs, err2 := evalExisting(abs)
	if err1 == nil && err2 == nil {
		if r, err := filepath.Rel(realDir, realAbs); err != nil || r == ".." || strings.HasPrefix(r, "../") {
			return ""
		}
	}
	return rel
}

// policyTightened applies a permission policy that just got stricter. Nothing
// is written to the agent and nothing restarts: the next ask is decided under
// the new ceiling. What is already showing as a card is decided again, and a
// card the ceiling now refuses is rejected at once.
func (mc *machine) policyTightened(ctx context.Context, ch policy.Change) {
	if !ch.Tightened {
		return
	}
	if !slices.ContainsFunc(mc.backs(), func(b backend.Backend) bool {
		_, ok := b.(backend.RuleHost)
		return ok
	}) {
		return
	}
	mc.audit.permissionTightened(false)
	for _, id := range mc.mat.TrackedIDs() {
		dir, ok := mc.mat.WorkspaceDir(id)
		rh, ruled := mc.ruleHost(id)
		if !ok || !ruled || dir == "" {
			continue
		}
		for _, req := range mc.mat.PendingPermissionRequests(id) {
			if res := mc.decideAsk(rh, dir, req); res.Verdict == decide.Reject {
				mc.answerAsk(dir, req, res)
				mc.mat.WithdrawPermission(req.SessionID, req.ID)
			}
		}
	}
}

// policyPollEvery is how often a running agent looks at policy.json: a
// tightening takes effect within this long. Not shorter: it is idle wakeups.
const policyPollEvery = 5 * time.Second

// watchPolicy follows policy.json for tightening, until ctx ends. It re-reads
// the file when its mtime or size moves, takes in only what is stricter
// (policy.Live), and calls apply with what changed. A file that does not parse
// is ignored with a log line — a half-written edit must not loosen or break
// anything — and one that loosens is ignored outright.
func watchPolicy(ctx context.Context, path string, live *policy.Live, every time.Duration, apply func(policy.Change)) {
	// The first look reads the file whatever its date: it may have changed since
	// live was loaded from it.
	var lastMod time.Time
	var lastSize int64 = -1
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		info, err := os.Stat(path)
		if err != nil || (info.ModTime().Equal(lastMod) && info.Size() == lastSize) {
			continue
		}
		lastMod, lastSize = info.ModTime(), info.Size()
		pol, err := policy.Load(path)
		if err != nil {
			logf("permissions: ignoring %s: %v", filepath.Base(path), err)
			continue
		}
		if ch := live.Tighten(pol.Permission); ch.Any() {
			apply(ch)
		}
	}
}

// The reply actor (PROTOCOL.md §6 permission.reply): who gave the answer.
// galopin cannot tell who is behind a reply, so the label is Cerea's word,
// kept in the local audit; it changes nothing about what a reply may do except
// that a review-model reply is once only.
const (
	actorUser        = "user"
	actorReviewModel = "review-model"
	// actorRule is Cerea's fixed rule: once only, and only for an ask galopin
	// itself checks (a plain read, outside access Secret rules would run, or a
	// relayed call this session lets run).
	actorRule = "rule"
	// maxActorReason caps the reason kept in the audit (display text that may
	// quote the command the model judged).
	maxActorReason = 300
)

// replyActor is permission.reply's optional `actor`. Absent is the user.
type replyActor struct {
	Kind    string `json:"kind"`
	ModelID string `json:"modelId,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

// by is the audit's `by` word: "user", or "auto" for a review model.
func (a replyActor) by() string {
	switch a.Kind {
	case actorReviewModel:
		return "auto"
	case actorRule:
		return "rule"
	}
	return actorUser
}

// parseActor validates an actor: absent or {kind:"user"} is a person; a
// review-model needs a model id, and its reason is capped.
func parseActor(raw *replyActor) (replyActor, *link.OpError) {
	if raw == nil || raw.Kind == "" || raw.Kind == actorUser {
		return replyActor{Kind: actorUser}, nil
	}
	if raw.Kind != actorReviewModel && raw.Kind != actorRule {
		return replyActor{}, opErrf("invalid", "actor.kind must be %q, %q or %q, got %q", actorUser, actorReviewModel, actorRule, raw.Kind)
	}
	if raw.Kind == actorReviewModel && raw.ModelID == "" {
		return replyActor{}, opErrf("invalid", "a review-model actor needs a modelId")
	}
	a := *raw
	if r := []rune(a.Reason); len(r) > maxActorReason {
		a.Reason = string(r[:maxActorReason])
	}
	return a, nil
}

// evalExisting resolves symlinks in the longest existing prefix of p (the file
// an edit creates does not exist yet) and appends the rest.
func evalExisting(p string) (string, error) {
	rest := ""
	for cur := p; ; {
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			return filepath.Join(real, rest), nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", os.ErrNotExist
		}
		rest = filepath.Join(filepath.Base(cur), rest)
		cur = parent
	}
}

// sanitizeAutoClasses reads an Auto map from the wire, failing closed: only a
// known class whose word is exactly "run" or "ask" is kept (secrets and loop are
// kept as "ask": they never run), and "rules" (Secret rules) for the outside
// class only; anything else, an unknown word or a map of the wrong shape
// included, is a class that asks.
func sanitizeAutoClasses(raw json.RawMessage) map[string]string {
	out := map[string]string{}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return out
	}
	for k, v := range m {
		c, err := decide.ParseClass(k)
		if err != nil {
			continue
		}
		w, _ := v.(string)
		if w == decide.AutoRules && c == decide.ClassOutside {
			out[string(c)] = decide.AutoRules // Secret rules: the outside-access class only
		} else if w == decide.AutoRun && c != decide.ClassSecrets && c != decide.ClassLoop {
			out[string(c)] = decide.AutoRun
		} else {
			out[string(c)] = decide.AutoAsk
		}
	}
	return out
}
