package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"galopin/internal/backend"
	"galopin/internal/decide"
	"galopin/internal/link"
	"galopin/internal/permrules"
)

// The schedule tools (PROTOCOL.md §6 "Agent tools", §5 "Machine calls"): a
// session's agent lists, creates, updates and deletes its owner's scheduled
// actions, and a scheduled run plans another check of its own. Schedules live
// in Cerea, so each tool is a machine call over the link; this file gates it
// first. One permission key, `schedule`, covers the four mutating tools, both
// as a rule and in the ceiling.

const (
	// scheduleKey is the permission key of the mutating schedule tools.
	scheduleKey = "schedule"
	// schedulesPerWindow mutating calls per root session within scheduleWindow,
	// counted before any card, like spawns.
	schedulesPerWindow = 5
	scheduleWindow     = 10 * time.Minute
	// maxScheduleName bounds a schedule's name.
	maxScheduleName = 200
	// maxScheduleRuns bounds maxOccurrences, as Cerea does (1 to 100000).
	maxScheduleRuns = 100000
	// maxAgainNote bounds schedule_again's note, as Cerea does.
	maxAgainNote = 1000
)

// machineCaller is the link's call half (link.Link), an interface so the
// tests can stand a fake Cerea in.
type machineCaller interface {
	Call(ctx context.Context, c link.Call) (json.RawMessage, *link.OpError)
	Supports(family string) bool
}

// scheduleCaller is the CallerFacts Cerea checks a call against (PROTOCOL.md
// §5): the session's workspace, and its root's selector word and grant.
type scheduleCaller struct {
	WorkspaceID    string   `json:"workspaceId"`
	PermissionMode string   `json:"permissionMode"`
	Coordination   []string `json:"coordination"`
}

// scheduleOutcome is what the gate makes of one schedule tool call.
type scheduleOutcome string

const (
	scheduleAuto   scheduleOutcome = "auto"   // no card
	scheduleAsk    scheduleOutcome = "ask"    // galopin's own card
	scheduleRefuse scheduleOutcome = "refuse" // refused before any card
)

// scheduleFacts are the inputs of the decision (PROTOCOL.md §6 "Schedule
// tools"): the tool, the ceiling's word for `schedule`, the rule's word
// (the session's Deny/Ask/Allow, which covers it, and the machine's own
// rules), whether the machine's own rules deny `schedule` outright, whether
// the calling session is a scheduled run, whether that run's schedule was
// itself made by a run (true when Cerea does not say), and whether the call
// only stops one of that run's own schedules.
type scheduleFacts struct {
	tool         string
	ceiling      permrules.Action
	grant        permrules.Action
	machineDeny  bool
	scheduledRun bool
	madeByRun    bool
	selfStop     bool
	// ownSetup: its runs are on an agent on the user's own setup, and the caller's
	// is not.
	ownSetup bool
}

// decideSchedule is the whole decision table. Its order matters, and the
// tests pin it: the ceiling's deny and the machine's own deny refuse,
// schedule_again outside a scheduled run is refused (there is nothing to
// check again), a ceiling of ask raises the card on Ask and Auto (on Allow it
// is answered once and runs, because Allow never asks), a run planning another
// check of, or stopping, its own schedule goes through (even under the
// session's Deny: it only repeats later what the schedule already does with
// the same access, or does less), the session's Deny refuses the rest, and
// only then do the tool's own rules apply.
//
//   - schedule_list: never a card; refused only when the ceiling denies.
//   - schedule_create: like an ordinary tool (Allow covers it, Ask cards, Deny
//     refuses) — except from a run of a schedule that a run itself made (or
//     where Cerea does not say), where it raises a card on Ask and Auto (the
//     runaway guard); on Allow the ask is auto-answered once and the create
//     runs, as every Allow call does.
//   - schedule_again: only from a scheduled run, with no card unless the
//     ceiling asks.
//   - schedule_update / schedule_delete: no card when the call only pauses or
//     deletes a schedule the caller is a run of; a card for anything else,
//     whatever the rule says.
func decideSchedule(f scheduleFacts) (scheduleOutcome, string) {
	if f.ceiling == permrules.Deny {
		return scheduleRefuse, "this machine's ceiling does not allow agents to manage schedules"
	}
	if f.tool == "schedule_list" {
		return scheduleAuto, ""
	}
	if f.machineDeny {
		return scheduleRefuse, "this machine's rules do not allow schedule changes"
	}
	if f.tool == "schedule_again" && !f.scheduledRun {
		return scheduleRefuse, "this session is not a scheduled run, so there is no schedule to check again; use schedule_create to schedule something"
	}
	if f.ceiling == permrules.Ask {
		return scheduleAsk, "ceiling"
	}
	if f.tool == "schedule_again" || (f.tool != "schedule_create" && f.selfStop) {
		return scheduleAuto, "own schedule"
	}
	if f.ownSetup && f.grant != permrules.Deny {
		return scheduleAsk, "own setup"
	}
	if f.grant == permrules.Deny {
		return scheduleRefuse, "this session's permissions (Deny) do not allow schedule changes"
	}
	switch f.tool {
	case "schedule_create":
		if f.scheduledRun && f.madeByRun {
			return scheduleAsk, "scheduled run"
		}
		if f.grant == permrules.Allow {
			return scheduleAuto, reasonAllowedByRules
		}
		return scheduleAsk, "rule"
	default:
		return scheduleAsk, "not own schedule"
	}
}

// earlyRefusal is decideSchedule's refusal before Cerea is asked anything:
// with what is not yet known (a scheduled run, self) read in the caller's
// favour, so a refusal here is one the full facts would give too.
func earlyRefusal(f scheduleFacts) error {
	f.scheduledRun = f.tool == "schedule_again"
	f.madeByRun = false
	f.selfStop = f.tool != "schedule_create"
	if outcome, reason := decideSchedule(f); outcome == scheduleRefuse {
		return refuse("%s", reason)
	}
	return nil
}

// scheduleFactsFor is the facts known before any machine call.
func (at *agentTools) scheduleFactsFor(ctx context.Context, tc *toolCaller, tool string) scheduleFacts {
	return scheduleFacts{
		tool: tool, ceiling: at.scheduleCeiling(), grant: at.scheduleGrant(ctx, tc),
		machineDeny: at.mc.live.Permission().Denied(decide.ClassAgents),
	}
}

// scheduleGrant is the session's decision for `schedule`: the same function as
// the coordination tools (Allow covers it, the machine's own allow lifts it, a
// ceiling or machine ask or deny caps it, Plan refuses it). Unknown is ask.
func (at *agentTools) scheduleGrant(_ context.Context, tc *toolCaller) permrules.Action {
	rh, ok := at.mc.backFor(tc.session.ID).(backend.RuleHost)
	if !ok {
		return permrules.Ask
	}
	st := at.mc.rootState(rh, tc.session.ID)
	// A schedule runs in the caller's own session: the same word.
	act, _ := decide.CoordinationFor(at.mc.decidePolicy(rh), st, scheduleKey, false, st.Mode, false)
	if act == permrules.Deny {
		return permrules.Ask
	}
	return act
}

func (at *agentTools) scheduleCeiling() permrules.Action {
	return at.mc.pol.Permission.Ceiling().Of(scheduleKey)
}

func (at *agentTools) callerFacts(tc *toolCaller) scheduleCaller {
	c := scheduleCaller{WorkspaceID: tc.workspaceID, PermissionMode: string(permrules.Ask), Coordination: []string{}}
	if rh, ok := at.mc.backFor(tc.session.ID).(backend.RuleHost); ok {
		c.PermissionMode = string(rh.PermissionMode(tc.session.ID))
	}
	return c
}

func (at *agentTools) machineCalls() machineCaller {
	if at.calls != nil {
		return at.calls
	}
	if at.mc.lnk == nil {
		return nil
	}
	return at.mc.lnk
}

// cereaCall makes one schedule.<op> call for the calling session and turns
// every failure into a refusal the model can read.
func (at *agentTools) cereaCall(ctx context.Context, tc *toolCaller, op string, args any) (json.RawMessage, error) {
	mcalls := at.machineCalls()
	if mcalls == nil {
		return nil, refuse("Cerea is not reachable from this machine right now; try again later")
	}
	if !mcalls.Supports(scheduleKey) {
		return nil, refuse("this Cerea does not support schedules from agents; update it")
	}
	res, operr := mcalls.Call(ctx, link.Call{
		Op: "schedule." + op, SessionID: tc.session.ID, RootSessionID: at.mc.mat.RootOf(tc.session.ID),
		Caller: at.callerFacts(tc), Args: args,
	})
	if operr != nil {
		switch operr.Code {
		case "unavailable":
			return nil, refuse("Cerea is not reachable right now (%s); try again later", operr.Message)
		case "unsupported":
			if op == "again" {
				return nil, refuse("this Cerea cannot plan another check yet; update it")
			}
			return nil, refuse("this Cerea does not support schedules from agents; update it")
		}
		return nil, refuse("Cerea refused this (%s): %s", operr.Code, operr.Message)
	}
	return res, nil
}

// scheduleItem is the part of a schedule.list item galopin reads.
type scheduleItem struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	RecurrenceText string   `json:"recurrenceText"`
	Timezone       string   `json:"timezone"`
	Paused         bool     `json:"paused"`
	Workspace      any      `json:"workspace"`
	Session        string   `json:"session"`
	PermissionMode string   `json:"permissionMode"`
	Coordination   []string `json:"coordination"`
	Self           bool     `json:"self"`
}

// findSchedule is one of this device's schedules by id, from a fresh list.
func (at *agentTools) findSchedule(ctx context.Context, tc *toolCaller, id string) (scheduleItem, error) {
	raw, err := at.cereaCall(ctx, tc, "list", map[string]any{})
	if err != nil {
		return scheduleItem{}, err
	}
	var list struct {
		Schedules []scheduleItem `json:"schedules"`
	}
	if json.Unmarshal(raw, &list) != nil {
		return scheduleItem{}, refuse("Cerea's schedule list was not readable")
	}
	for _, s := range list.Schedules {
		if s.ID == id {
			return s, nil
		}
	}
	return scheduleItem{}, refuse("no schedule %q on this machine; use schedule_list", id)
}

// runContext is what Cerea says about the calling session (schedule.context).
type runContext struct {
	// runOf is the schedule the session is a run of, "" for none and "unknown"
	// for an unreadable answer (unknown is not "not a run").
	runOf string
	// madeByRun says that schedule was itself made by a run. An older Cerea
	// does not say (byRun absent), which reads as true: the guard stays.
	madeByRun bool
}

// scheduleContext asks Cerea whether the caller is a scheduled run.
func (at *agentTools) scheduleContext(ctx context.Context, tc *toolCaller) (runContext, error) {
	raw, err := at.cereaCall(ctx, tc, "context", map[string]any{})
	if err != nil {
		return runContext{}, err
	}
	var c struct {
		ScheduledRunOf *string `json:"scheduledRunOf"`
		ByRun          *bool   `json:"byRun"`
	}
	if json.Unmarshal(raw, &c) != nil {
		return runContext{runOf: "unknown", madeByRun: true}, nil
	}
	if c.ScheduledRunOf == nil {
		return runContext{}, nil
	}
	return runContext{runOf: *c.ScheduledRunOf, madeByRun: c.ByRun == nil || *c.ByRun}, nil
}

// scheduleFields are the create/update fields, decoded strictly.
type scheduleFields struct {
	Name           *string          `json:"name,omitempty"`
	Prompt         *string          `json:"prompt,omitempty"`
	Recurrence     *json.RawMessage `json:"recurrence,omitempty"`
	Timezone       *string          `json:"timezone,omitempty"`
	WorkspaceID    *string          `json:"workspaceId,omitempty"`
	Session        *string          `json:"session,omitempty"`
	PermissionMode *string          `json:"permissionMode,omitempty"`
	AgentMode      *string          `json:"agentMode,omitempty"`
	Coordination   *[]string        `json:"coordination,omitempty"`
	Paused         *bool            `json:"paused,omitempty"`
	// MaxOccurrences stops the schedule after that many runs. ClearMax (update
	// only) removes an earlier limit: the model wrote null or 0.
	MaxOccurrences *int `json:"maxOccurrences,omitempty"`
	ClearMax       bool `json:"-"`
}

// decodeObject reads a JSON object, refusing any key not in allowed.
func decodeObject(raw []byte, what string, allowed ...string) (map[string]json.RawMessage, error) {
	var m map[string]json.RawMessage
	if len(raw) == 0 || string(raw) == "null" {
		return map[string]json.RawMessage{}, nil
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, refuse("%s is not a JSON object", what)
	}
	ok := map[string]bool{}
	for _, k := range allowed {
		ok[k] = true
	}
	for k := range m {
		if !ok[k] {
			return nil, refuse("unsupported key %q in %s (allowed: %s)", k, what, strings.Join(allowed, ", "))
		}
	}
	return m, nil
}

// readFields decodes the schedule fields present in m. An empty string (and
// an empty coordination list for create) means "not given": opencode makes
// every tool argument required, so the model passes "" for a default.
func readFields(m map[string]json.RawMessage) (scheduleFields, error) {
	var f scheduleFields
	str := func(key string, dst **string) error {
		v, ok := m[key]
		if !ok || string(v) == "null" {
			return nil
		}
		var s string
		if json.Unmarshal(v, &s) != nil {
			return refuse("%s must be a string", key)
		}
		if strings.TrimSpace(s) == "" {
			return nil
		}
		*dst = &s
		return nil
	}
	for key, dst := range map[string]**string{
		"name": &f.Name, "prompt": &f.Prompt, "timezone": &f.Timezone, "workspaceId": &f.WorkspaceID,
		"session": &f.Session, "permissionMode": &f.PermissionMode, "agentMode": &f.AgentMode,
	} {
		if err := str(key, dst); err != nil {
			return f, err
		}
	}
	if v, ok := m["recurrence"]; ok && string(v) != "null" && string(v) != `""` {
		var probe map[string]any
		if json.Unmarshal(v, &probe) != nil {
			return f, refuse("recurrence must be an object such as {\"type\":\"daily\",\"at\":\"09:00\"}")
		}
		rv := v
		f.Recurrence = &rv
	}
	if v, ok := m["coordination"]; ok && string(v) != "null" {
		var keys []string
		if json.Unmarshal(v, &keys) != nil {
			return f, refuse("coordination must be a list of strings")
		}
		f.Coordination = &keys
	}
	if v, ok := m["paused"]; ok && string(v) != "null" {
		var b bool
		if json.Unmarshal(v, &b) != nil {
			return f, refuse("paused must be true or false")
		}
		f.Paused = &b
	}
	if v, ok := m["maxOccurrences"]; ok {
		if string(v) == "null" {
			f.ClearMax = true
		} else {
			var n float64
			if json.Unmarshal(v, &n) != nil || n != float64(int(n)) {
				return f, refuse("maxOccurrences must be a whole number of runs (1 to %d), or 0 for no limit", maxScheduleRuns)
			}
			switch {
			case n == 0:
				f.ClearMax = true
			case n < 1 || n > maxScheduleRuns:
				return f, refuse("maxOccurrences must be between 1 and %d (0 for no limit)", maxScheduleRuns)
			default:
				i := int(n)
				f.MaxOccurrences = &i
			}
		}
	}
	if f.Name != nil && len(*f.Name) > maxScheduleName {
		return f, refuse("name is longer than %d characters", maxScheduleName)
	}
	if f.Prompt != nil && len(*f.Prompt) > maxToolText {
		return f, refuse("prompt is longer than %d bytes; shorten it or put the detail in a file the run can read", maxToolText)
	}
	if f.PermissionMode != nil && !permrules.Action(*f.PermissionMode).Valid() {
		return f, refuse("permissionMode must be deny, ask or allow")
	}
	if f.AgentMode != nil && *f.AgentMode != "plan" && *f.AgentMode != "build" {
		return f, refuse("agentMode must be \"plan\" (read-only runs) or \"build\"")
	}
	if f.Session != nil && *f.Session != "new" && *f.Session != "this" {
		return f, refuse("session must be \"new\" or \"this\"")
	}
	return f, nil
}

// describeRecurrence is the card's timetable line for a recurrence the
// model wrote (Cerea's own recurrenceText is what list returns).
func describeRecurrence(raw json.RawMessage) string {
	var r struct {
		Type  string `json:"type"`
		Every int    `json:"every"`
		At    string `json:"at"`
		Day   *int   `json:"day"`
		Expr  string `json:"expr"`
	}
	if json.Unmarshal(raw, &r) != nil {
		return string(raw)
	}
	days := []string{"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"}
	switch r.Type {
	case "hours":
		if r.Every == 1 {
			return "every hour"
		}
		return fmt.Sprintf("every %d hours", r.Every)
	case "daily":
		return "every day at " + r.At
	case "weekdays":
		return "weekdays at " + r.At
	case "weekly":
		if r.Day != nil && *r.Day >= 0 && *r.Day < 7 {
			return fmt.Sprintf("every %s at %s", days[*r.Day], r.At)
		}
	case "cron":
		return "cron " + r.Expr
	}
	return string(raw)
}

// cardFields is the card's view of the fields: everything a person must see
// to approve, the full prompt included.
func (at *agentTools) cardFields(tc *toolCaller, f scheduleFields) map[string]any {
	out := map[string]any{}
	if f.Name != nil {
		out["name"] = *f.Name
	}
	if f.Recurrence != nil {
		out["recurrence"] = *f.Recurrence
		out["recurrenceText"] = describeRecurrence(*f.Recurrence)
	}
	if f.Timezone != nil {
		out["timezone"] = *f.Timezone
	}
	if f.WorkspaceID != nil {
		ws := map[string]any{"id": *f.WorkspaceID}
		if w, ok := at.mc.workspaces.Get(*f.WorkspaceID); ok {
			ws["name"] = w.Name
		}
		out["workspace"] = ws
	}
	if f.Session != nil {
		if *f.Session == "this" {
			out["session"] = map[string]any{"sessionId": at.mc.mat.RootOf(tc.session.ID), "title": tc.session.Title}
		} else {
			out["session"] = "new"
		}
	}
	if f.PermissionMode != nil {
		out["permissionMode"] = *f.PermissionMode
	}
	if f.AgentMode != nil {
		out["agentMode"] = *f.AgentMode
	}
	if f.Coordination != nil {
		out["coordination"] = *f.Coordination
	}
	if f.MaxOccurrences != nil {
		out["maxOccurrences"] = *f.MaxOccurrences
	} else if f.ClearMax {
		out["maxOccurrences"] = nil
	}
	if f.Prompt != nil {
		out["prompt"] = *f.Prompt
	}
	if f.Paused != nil {
		out["paused"] = *f.Paused
	}
	return out
}

// scheduleGate runs the decision for a mutating call and, when it says ask,
// raises the card. It returns whether the call went through without a card.
func (at *agentTools) scheduleGate(ctx context.Context, tc *toolCaller, call backend.ToolCall, f scheduleFacts, ref string, req backend.PermissionRequest) (bool, error) {
	outcome, reason := decideSchedule(f)
	if outcome == scheduleRefuse {
		return false, refuse("%s", reason)
	}
	// The rate window, per root, counted before any card (like spawns).
	root := at.mc.mat.RootOf(tc.session.ID)
	at.mu.Lock()
	now := at.now()
	at.scheduleLog[root] = recent(at.scheduleLog[root], now, scheduleWindow)
	if len(at.scheduleLog[root]) >= schedulesPerWindow {
		at.mu.Unlock()
		return false, refuse("schedule rate limit: at most %d schedule changes per %d minutes", schedulesPerWindow, int(scheduleWindow.Minutes()))
	}
	at.scheduleLog[root] = append(at.scheduleLog[root], now)
	at.mu.Unlock()

	if outcome == scheduleAuto {
		at.mc.audit.agentToolSchedule(call.Tool, tc.session.ID, ref, "allow", reason)
		return true, nil
	}
	if req.Metadata == nil {
		req.Metadata = map[string]any{}
	}
	req.Tool = call.Tool
	req.Metadata["reason"] = reason
	decision, message, err := at.ask(ctx, tc, call, req)
	if err != nil {
		return false, err
	}
	if decision != backend.DecisionOnce {
		return false, declined(message)
	}
	return false, nil
}

// scheduleList implements schedule_list.
func (at *agentTools) scheduleList(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, error) {
	if _, err := decodeObject(call.Args, "the arguments", "note"); err != nil {
		return "", err
	}
	if outcome, reason := decideSchedule(scheduleFacts{tool: call.Tool, ceiling: at.scheduleCeiling()}); outcome == scheduleRefuse {
		return "", refuse("%s", reason)
	}
	raw, err := at.cereaCall(ctx, tc, "list", map[string]any{})
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// scheduleCreate implements schedule_create; the second result is the
// schedule's name for the audit row.
func (at *agentTools) scheduleCreate(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	m, err := decodeObject(call.Args, "the arguments",
		"name", "prompt", "recurrence", "timezone", "workspaceId", "session", "permissionMode", "agentMode", "coordination", "maxOccurrences")
	if err != nil {
		return "", "", err
	}
	f, err := readFields(m)
	if err != nil {
		return "", "", err
	}
	f.ClearMax = false // nothing to clear on a new schedule: 0 or null is "no limit"
	if f.Name == nil {
		return "", "", refuse("name is required: say what the schedule does, it outlives this session")
	}
	ref := *f.Name
	if f.Prompt == nil {
		return "", ref, refuse("prompt is required: everything each run needs, it cannot see this conversation")
	}
	if f.Recurrence == nil {
		return "", ref, refuse("recurrence is required, e.g. {\"type\":\"daily\",\"at\":\"09:00\"}")
	}
	if f.PermissionMode == nil {
		return "", ref, refuse("permissionMode is required: deny, ask or allow (no looser than your own)")
	}
	if f.Session == nil {
		s := "new"
		f.Session = &s
	}
	if f.WorkspaceID == nil {
		f.WorkspaceID = &tc.workspaceID
	}
	facts := at.scheduleFactsFor(ctx, tc, call.Tool)
	if err := earlyRefusal(facts); err != nil {
		return "", ref, err
	}
	run, err := at.scheduleContext(ctx, tc)
	if err != nil {
		return "", ref, err
	}
	facts.scheduledRun, facts.madeByRun = run.runOf != "", run.madeByRun
	meta := map[string]any{"schedule": at.cardFields(tc, f)}
	if facts.scheduledRun {
		meta["scheduledRun"] = true
	}
	card := backend.PermissionRequest{Title: "Create a schedule: " + *f.Name, Metadata: meta}
	// A new session is the default agent's.
	if *f.Session == "new" && at.ownEscalation(at.mc.backFor(tc.session.ID), at.mc.defaultBack()) {
		facts.ownSetup, meta["ownSetup"] = true, true
		card.Title += ". " + ownSetupNote
	}
	auto, err := at.scheduleGate(ctx, tc, call, facts, ref, card)
	if err != nil {
		return "", ref, err
	}
	args := map[string]any{
		"name": *f.Name, "prompt": *f.Prompt, "recurrence": *f.Recurrence, "workspaceId": *f.WorkspaceID,
		"session": *f.Session, "permissionMode": *f.PermissionMode,
	}
	if f.Timezone != nil {
		args["timezone"] = *f.Timezone
	}
	if f.AgentMode != nil {
		args["agentMode"] = *f.AgentMode
	}
	if f.Coordination != nil && len(*f.Coordination) > 0 {
		args["coordination"] = *f.Coordination
	}
	if f.MaxOccurrences != nil {
		args["maxOccurrences"] = *f.MaxOccurrences
	}
	raw, err := at.cereaCall(ctx, tc, "create", args)
	if err != nil {
		return "", ref, err
	}
	return withAutoApproved(raw, auto), ref, nil
}

// scheduleUpdate implements schedule_update.
func (at *agentTools) scheduleUpdate(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	m, err := decodeObject(call.Args, "the arguments", "id", "changes")
	if err != nil {
		return "", "", err
	}
	var id string
	if v, ok := m["id"]; !ok || json.Unmarshal(v, &id) != nil || strings.TrimSpace(id) == "" {
		return "", "", refuse("id is required (a schedule id from schedule_list)")
	}
	cm, err := decodeObject(m["changes"], "changes",
		"name", "prompt", "recurrence", "timezone", "workspaceId", "permissionMode", "agentMode", "coordination", "paused", "maxOccurrences")
	if err != nil {
		return "", id, err
	}
	f, err := readFields(cm)
	if err != nil {
		return "", id, err
	}
	changes := map[string]any{}
	fields := at.cardFields(tc, f)
	for k, v := range fields {
		if k == "recurrenceText" {
			continue
		}
		if k == "workspace" {
			changes["workspaceId"] = *f.WorkspaceID
			continue
		}
		changes[k] = v
	}
	if len(changes) == 0 {
		return "", id, refuse("changes is empty: give at least one field to change (or paused)")
	}
	facts := at.scheduleFactsFor(ctx, tc, call.Tool)
	if err := earlyRefusal(facts); err != nil {
		return "", id, err
	}
	target, err := at.findSchedule(ctx, tc, id)
	if err != nil {
		return "", id, err
	}
	facts.selfStop = target.Self && len(changes) == 1 && f.Paused != nil && *f.Paused
	card := backend.PermissionRequest{
		Title: "Change the schedule: " + target.Name,
		Metadata: map[string]any{
			"schedule": map[string]any{"id": id, "name": target.Name, "recurrenceText": target.RecurrenceText, "self": target.Self},
			"changes":  fields,
		},
	}
	// What a changed schedule runs on is not listed: the default agent stands for it.
	if f.Prompt != nil && at.ownEscalation(at.mc.backFor(tc.session.ID), at.mc.defaultBack()) {
		facts.ownSetup, card.Metadata["ownSetup"] = true, true
		card.Title += ". " + ownSetupNote
	}
	auto, err := at.scheduleGate(ctx, tc, call, facts, id, card)
	if err != nil {
		return "", id, err
	}
	changes["id"] = id
	raw, err := at.cereaCall(ctx, tc, "update", changes)
	if err != nil {
		return "", id, err
	}
	return withAutoApproved(raw, auto), id, nil
}

// scheduleDelete implements schedule_delete.
func (at *agentTools) scheduleDelete(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	args, err := decodeArgs(call.Args, "id")
	if err != nil {
		return "", "", err
	}
	id := strings.TrimSpace(args["id"])
	if id == "" {
		return "", "", refuse("id is required (a schedule id from schedule_list)")
	}
	facts := at.scheduleFactsFor(ctx, tc, call.Tool)
	if err := earlyRefusal(facts); err != nil {
		return "", id, err
	}
	target, err := at.findSchedule(ctx, tc, id)
	if err != nil {
		return "", id, err
	}
	facts.selfStop = target.Self
	auto, err := at.scheduleGate(ctx, tc, call, facts, id, backend.PermissionRequest{
		Title:    "Delete the schedule: " + target.Name,
		Metadata: map[string]any{"schedule": map[string]any{"id": id, "name": target.Name, "recurrenceText": target.RecurrenceText, "self": target.Self}},
	})
	if err != nil {
		return "", id, err
	}
	raw, err := at.cereaCall(ctx, tc, "delete", map[string]any{"id": id})
	if err != nil {
		return "", id, err
	}
	return withAutoApproved(raw, auto), id, nil
}

// againFields decodes schedule_again's arguments into the call's args. As in
// readFields, "" and 0 mean "not given": opencode makes every argument
// required. Cerea holds the limits on the time (15 minutes to 30 days).
func againFields(raw []byte) (map[string]any, error) {
	m, err := decodeObject(raw, "the arguments", "in_minutes", "at", "note")
	if err != nil {
		return nil, err
	}
	args := map[string]any{}
	if v, ok := m["in_minutes"]; ok && string(v) != "null" && string(v) != `""` {
		var n float64
		if json.Unmarshal(v, &n) != nil || n != float64(int(n)) || n < 0 {
			return nil, refuse("in_minutes must be a whole number of minutes from now, or 0 when you give at")
		}
		if n > 0 {
			args["inMinutes"] = int(n)
		}
	}
	for _, key := range []string{"at", "note"} {
		v, ok := m[key]
		if !ok || string(v) == "null" {
			continue
		}
		var s string
		if json.Unmarshal(v, &s) != nil {
			return nil, refuse("%s must be a string", key)
		}
		if strings.TrimSpace(s) != "" {
			args[key] = s
		}
	}
	_, in := args["inMinutes"]
	_, when := args["at"]
	if in == when {
		return nil, refuse("give exactly one of in_minutes (minutes from now) and at (an ISO 8601 time with its offset, such as 2026-01-31T09:00:00+01:00)")
	}
	if note, ok := args["note"].(string); ok && utf8.RuneCountInString(note) > maxAgainNote {
		return nil, refuse("note is longer than %d characters", maxAgainNote)
	}
	return args, nil
}

// scheduleAgain implements schedule_again: one extra run of the schedule the
// caller is a run of. The second result is that schedule's id for the audit
// row.
func (at *agentTools) scheduleAgain(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	args, err := againFields(call.Args)
	if err != nil {
		return "", "", err
	}
	facts := at.scheduleFactsFor(ctx, tc, call.Tool)
	if err := earlyRefusal(facts); err != nil {
		return "", "", err
	}
	run, err := at.scheduleContext(ctx, tc)
	if err != nil {
		return "", "", err
	}
	facts.scheduledRun, facts.madeByRun = run.runOf != "", run.madeByRun
	ref := run.runOf
	auto, err := at.scheduleGate(ctx, tc, call, facts, ref, backend.PermissionRequest{
		Title:    "Plan another check of this schedule",
		Metadata: map[string]any{"schedule": map[string]any{"id": ref, "self": true}, "again": args},
	})
	if err != nil {
		return "", ref, err
	}
	raw, err := at.cereaCall(ctx, tc, "again", args)
	if err != nil {
		return "", ref, err
	}
	return withAutoApproved(raw, auto), ref, nil
}

// withAutoApproved adds autoApproved:true to a result that went through
// without a card, as the session tools do.
func withAutoApproved(raw json.RawMessage, auto bool) string {
	if !auto {
		return string(raw)
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil || m == nil {
		m = map[string]any{}
	}
	m["autoApproved"] = true
	body, _ := json.Marshal(m)
	return string(body)
}
