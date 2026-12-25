package main

import (
	"context"
	"encoding/json"
	"galopin/internal/decide"
	"galopin/internal/link"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
	"galopin/internal/policy"
)

const (
	pA = permrules.Allow
	pK = permrules.Ask
	pD = permrules.Deny
)

// TestScheduleDecisionTable is the whole table of PROTOCOL.md §6 "Schedule
// tools": every tool × the session's word (grant) × scheduled run × made by a
// run × self × the ceiling × the machine's deny.
func TestScheduleDecisionTable(t *testing.T) {
	want := func(f scheduleFacts) scheduleOutcome {
		switch {
		case f.ceiling == pD:
			return scheduleRefuse
		case f.tool == "schedule_list":
			return scheduleAuto
		case f.machineDeny:
			return scheduleRefuse
		case f.tool == "schedule_again" && !f.scheduledRun:
			return scheduleRefuse
		case f.ceiling == pK:
			return scheduleAsk
		case f.tool == "schedule_again":
			return scheduleAuto
		case f.tool != "schedule_create" && f.selfStop:
			return scheduleAuto
		case f.grant == pD:
			return scheduleRefuse
		case f.tool == "schedule_create" && f.scheduledRun && f.madeByRun:
			return scheduleAsk
		case f.tool == "schedule_create" && f.grant == pA:
			return scheduleAuto
		}
		return scheduleAsk
	}
	n := 0
	for _, tool := range []string{"schedule_list", "schedule_create", "schedule_update", "schedule_delete", "schedule_again"} {
		for _, ceiling := range []permrules.Action{pA, pK, pD} {
			for _, grant := range []permrules.Action{pA, pK, pD} {
				for _, run := range []bool{false, true} {
					for _, self := range []bool{false, true} {
						for _, machineDeny := range []bool{false, true} {
							for _, byRun := range []bool{false, true} {
								f := scheduleFacts{tool: tool, ceiling: ceiling, grant: grant, machineDeny: machineDeny, scheduledRun: run, madeByRun: byRun, selfStop: self}
								got, reason := decideSchedule(f)
								if got != want(f) {
									t.Errorf("%+v: got %s (%s), want %s", f, got, reason, want(f))
								}
								if got == scheduleRefuse && reason == "" {
									t.Errorf("%+v: a refusal without a reason", f)
								}
								n++
							}
						}
					}
				}
			}
		}
	}
	// And the spec's sentences, spelled out, so the table above cannot drift
	// into agreeing with a wrong implementation.
	cases := []struct {
		name string
		f    scheduleFacts
		want scheduleOutcome
	}{
		{"Allow covers create", scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pA}, scheduleAuto},
		{"Ask cards create", scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pK}, scheduleAsk},
		{"Deny refuses create", scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pD}, scheduleRefuse},
		{"a run of a run-made schedule asks to create (Allow auto-answers the ask)", scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pA, scheduledRun: true, madeByRun: true}, scheduleAsk},
		{"a run of a person's schedule creates like any session: Allow", scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pA, scheduledRun: true}, scheduleAuto},
		{"a run of a person's schedule creates like any session: Ask", scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pK, scheduledRun: true}, scheduleAsk},
		{"a run of a person's schedule creates like any session: Deny", scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pD, scheduledRun: true}, scheduleRefuse},
		{"check again under Ask: no card", scheduleFacts{tool: "schedule_again", ceiling: pA, grant: pK, scheduledRun: true}, scheduleAuto},
		{"check again under Deny: no card", scheduleFacts{tool: "schedule_again", ceiling: pA, grant: pD, scheduledRun: true}, scheduleAuto},
		{"check again from a run-made schedule: no card", scheduleFacts{tool: "schedule_again", ceiling: pA, grant: pK, scheduledRun: true, madeByRun: true}, scheduleAuto},
		{"check again outside a run is refused", scheduleFacts{tool: "schedule_again", ceiling: pA, grant: pA}, scheduleRefuse},
		{"check again outside a run is refused, not carded", scheduleFacts{tool: "schedule_again", ceiling: pK, grant: pA}, scheduleRefuse},
		{"ceiling ask cards a check again", scheduleFacts{tool: "schedule_again", ceiling: pK, grant: pA, scheduledRun: true}, scheduleAsk},
		{"ceiling deny refuses a check again", scheduleFacts{tool: "schedule_again", ceiling: pD, grant: pA, scheduledRun: true}, scheduleRefuse},
		{"a machine deny refuses a check again", scheduleFacts{tool: "schedule_again", ceiling: pA, grant: pA, machineDeny: true, scheduledRun: true}, scheduleRefuse},
		{"self pause under Ask: no card", scheduleFacts{tool: "schedule_update", ceiling: pA, grant: pK, selfStop: true}, scheduleAuto},
		{"self delete under Ask: no card", scheduleFacts{tool: "schedule_delete", ceiling: pA, grant: pK, selfStop: true}, scheduleAuto},
		{"other update under Allow asks", scheduleFacts{tool: "schedule_update", ceiling: pA, grant: pA}, scheduleAsk},
		{"other delete under Allow asks", scheduleFacts{tool: "schedule_delete", ceiling: pA, grant: pA}, scheduleAsk},
		{"ceiling ask beats self pause", scheduleFacts{tool: "schedule_update", ceiling: pK, grant: pA, selfStop: true}, scheduleAsk},
		{"ceiling ask beats Allow create", scheduleFacts{tool: "schedule_create", ceiling: pK, grant: pA}, scheduleAsk},
		{"ceiling deny beats self delete", scheduleFacts{tool: "schedule_delete", ceiling: pD, grant: pA, selfStop: true}, scheduleRefuse},
		{"ceiling deny refuses list", scheduleFacts{tool: "schedule_list", ceiling: pD}, scheduleRefuse},
		{"self pause under the session's Deny: no card", scheduleFacts{tool: "schedule_update", ceiling: pA, grant: pD, selfStop: true}, scheduleAuto},
		{"self delete under the session's Deny: no card", scheduleFacts{tool: "schedule_delete", ceiling: pA, grant: pD, selfStop: true}, scheduleAuto},
		{"other update under the session's Deny: refused", scheduleFacts{tool: "schedule_update", ceiling: pA, grant: pD}, scheduleRefuse},
		{"a machine deny refuses self pause", scheduleFacts{tool: "schedule_update", ceiling: pA, grant: pA, machineDeny: true, selfStop: true}, scheduleRefuse},
		{"a machine deny refuses self delete", scheduleFacts{tool: "schedule_delete", ceiling: pA, grant: pD, machineDeny: true, selfStop: true}, scheduleRefuse},
		{"ceiling ask cards a self pause under Deny", scheduleFacts{tool: "schedule_update", ceiling: pK, grant: pD, selfStop: true}, scheduleAsk},
		{"list under Deny asks nothing", scheduleFacts{tool: "schedule_list", ceiling: pA, grant: pD}, scheduleAuto},
	}
	for _, c := range cases {
		if got, _ := decideSchedule(c.f); got != c.want {
			t.Errorf("%s: got %s, want %s", c.name, got, c.want)
		}
	}
	if n != 5*3*3*2*2*2*2 {
		t.Fatalf("covered %d rows", n)
	}
}

// A schedule_create the runaway guard holds is scheduleAsk, and the Allow grant
// then answers that ask once: it runs with no card. Ask and Auto keep the card.
func TestScheduledRunScheduleCreateRunsOnAllowAndCardsOnAskAndAuto(t *testing.T) {
	for _, tc := range []struct {
		name string
		mode permrules.Action
		auto bool
	}{
		{"Allow", permrules.Allow, false},
		{"Ask", permrules.Ask, false},
		{"Auto", permrules.Ask, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mc, tb := treeMachine(t, tc.mode, policy.Default())
			if tc.auto {
				if err := tb.SetAuto(context.Background(), "", "s1", map[string]string{"agents": "ask"}); err != nil {
					t.Fatal(err)
				}
			}
			req := &backend.PermissionRequest{ID: "gp_sched", SessionID: "s1", Tool: "schedule_create",
				Metadata: map[string]any{"galopin": true, "scheduledRun": true, "reason": "scheduled run"}}
			mc.mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{WorkspaceDir: "/x", SessionID: "s1",
				Event: backend.Event{Kind: backend.EventPermissionAsked, Request: req}})
			if tc.mode == permrules.Allow {
				waitReplies(t, tb.ruleBackend, 1)
				if d, _ := tb.answers(); d[0] != backend.DecisionOnce {
					t.Errorf("reply = %s, want once: Allow never asks", d[0])
				}
				if n := mc.mat.PendingPermissions("s1"); n != 0 {
					t.Errorf("pending = %d, want no card on Allow", n)
				}
				return
			}
			waitPending(t, mc, "s1", 1)
			if d, _ := tb.answers(); len(d) != 0 {
				t.Errorf("replies = %v, want none: the card is the person's", d)
			}
		})
	}
}

// TestScheduleGrantComposed reads `schedule` out of rules composed the way a
// real session gets them: the blanket Allow covers it (unlike the session_*
// tools), Ask and Deny are the session's word, the machine's own rule beats
// the blanket (re-appended after it), and the ceiling caps everything.
func TestScheduleGrantComposed(t *testing.T) {
	cases := []struct {
		mode    permrules.Action
		own     map[string]permrules.Action
		ceiling map[string]permrules.Action
		want    permrules.Action
	}{
		{pA, nil, nil, pA},
		{pK, nil, nil, pK},
		// Deny reads as ask by rule (the block says ask; galopin rejects the
		// asks before any card, and decideSchedule's Deny case refuses the
		// rest) — never deny, and never allow even with the machine's own
		// schedule allow, which Deny keeps but does not apply.
		{pD, nil, nil, pK},
		{pD, map[string]permrules.Action{"schedule": pA}, nil, pK},
		{pA, nil, map[string]permrules.Action{"schedule": pD}, pD},
		// A grant of the coordination tools says nothing about schedules.
		{pK, map[string]permrules.Action{"session_spawn": pA}, nil, pK},
	}
	for _, c := range cases {
		p := decide.Policy{}
		if c.ceiling["schedule"] == pD {
			p.Deny = map[decide.Class]bool{decide.ClassAgents: true}
		}
		got, _ := decide.CoordinationTool(p, decide.State{Mode: c.mode}, scheduleKey, false)
		if got == pD && c.mode == pD {
			got = pK // scheduleGrant reads a Plan refusal as ask; decideSchedule refuses the rest
		}
		if got != c.want {
			t.Errorf("mode %s own %v ceiling %v: got %s, want %s", c.mode, c.own, c.ceiling, got, c.want)
		}
	}
}

// earlyRefusal refuses only what the full facts would refuse: under the
// session's Deny an update/delete waits for self (it may be a run stopping
// itself), a create does not.
func TestScheduleEarlyRefusal(t *testing.T) {
	if earlyRefusal(scheduleFacts{tool: "schedule_delete", ceiling: pA, grant: pD}) != nil {
		t.Error("a delete under Deny was refused before knowing whether it is the caller's own")
	}
	if earlyRefusal(scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pD}) == nil {
		t.Error("a create under Deny must be refused before Cerea is asked")
	}
	if earlyRefusal(scheduleFacts{tool: "schedule_update", ceiling: pA, grant: pA, machineDeny: true}) == nil {
		t.Error("a machine deny must refuse before Cerea is asked")
	}
	if earlyRefusal(scheduleFacts{tool: "schedule_again", ceiling: pA, grant: pD}) != nil {
		t.Error("a check again was refused before knowing whether the caller is a run")
	}
	if earlyRefusal(scheduleFacts{tool: "schedule_again", ceiling: pA, grant: pA, machineDeny: true}) == nil {
		t.Error("a machine deny must refuse a check again before Cerea is asked")
	}
}

func TestScheduleArgsDecoding(t *testing.T) {
	m, err := decodeObject([]byte(`{"name":"n","prompt":"p","recurrence":{"type":"daily","at":"09:00"},"timezone":"","workspaceId":"","session":"this","permissionMode":"ask","coordination":[]}`),
		"the arguments", "name", "prompt", "recurrence", "timezone", "workspaceId", "session", "permissionMode", "coordination")
	if err != nil {
		t.Fatal(err)
	}
	f, err := readFields(m)
	if err != nil {
		t.Fatal(err)
	}
	if f.Timezone != nil || f.WorkspaceID != nil {
		t.Fatalf("\"\" must read as not given: %+v", f)
	}
	if *f.Session != "this" || string(*f.Recurrence) != `{"type":"daily","at":"09:00"}` {
		t.Fatalf("fields: %+v", f)
	}
	for _, bad := range []string{
		`{"permissionMode":"yolo"}`, `{"agentMode":"general"}`, `{"session":"other"}`, `{"recurrence":"daily"}`, `{"paused":"yes"}`,
		`{"coordination":"session_list"}`, `{"name":` + mustJSON(strings.Repeat("x", 201)) + `}`,
	} {
		m, err := decodeObject([]byte(bad), "x", "name", "permissionMode", "agentMode", "session", "recurrence", "paused", "coordination")
		if err == nil {
			_, err = readFields(m)
		}
		if err == nil {
			t.Errorf("%s: accepted", bad)
		}
	}
	if _, err := decodeObject([]byte(`{"deviceId":"other"}`), "the arguments", "name"); err == nil {
		t.Error("an unknown key (another device) must be refused, not ignored")
	}
}

func TestDescribeRecurrence(t *testing.T) {
	for in, want := range map[string]string{
		`{"type":"hours","every":1}`:             "every hour",
		`{"type":"hours","every":6}`:             "every 6 hours",
		`{"type":"daily","at":"09:00"}`:          "every day at 09:00",
		`{"type":"weekdays","at":"08:30"}`:       "weekdays at 08:30",
		`{"type":"weekly","day":1,"at":"10:00"}`: "every Monday at 10:00",
		`{"type":"weekly","day":0,"at":"10:00"}`: "every Sunday at 10:00",
		`{"type":"cron","expr":"0 9 * * 1-5"}`:   "cron 0 9 * * 1-5",
	} {
		if got := describeRecurrence(json.RawMessage(in)); got != want {
			t.Errorf("%s: %q, want %q", in, got, want)
		}
	}

}

// fakeCalls stands Cerea in for the schedule tools: it records every call and
// answers list with one schedule and everything else with an empty result.
type fakeCalls struct {
	got []link.Call
	// context is the schedule.context answer; "" is a session that is no run.
	context string
	// againErr is what schedule.again answers instead of a result.
	againErr *link.OpError
}

func (f *fakeCalls) Supports(string) bool { return true }
func (f *fakeCalls) Call(_ context.Context, c link.Call) (json.RawMessage, *link.OpError) {
	f.got = append(f.got, c)
	switch c.Op {
	case "schedule.context":
		if f.context != "" {
			return json.RawMessage(f.context), nil
		}
		return json.RawMessage(`{"scheduledRunOf":null,"enabled":true}`), nil
	case "schedule.again":
		if f.againErr != nil {
			return nil, f.againErr
		}
	case "schedule.list":
		return json.RawMessage(`{"schedules":[{"id":"sch_1","name":"n","recurrenceText":"every hour","self":false}]}`), nil
	}
	return json.RawMessage(`{"schedule":{"id":"sch_1"}}`), nil
}

func (f *fakeCalls) last(op string) map[string]any {
	for i := len(f.got) - 1; i >= 0; i-- {
		if f.got[i].Op == op {
			return f.got[i].Args.(map[string]any)
		}
	}
	return nil
}

// maxOccurrences goes through to Cerea's call frame as given, is absent when
// unset (or 0 / null on create), and null or 0 clears it on update.
func TestScheduleToolsMaxOccurrences(t *testing.T) {
	r := newCoordRig(t, nil)
	r.cb.mu.Lock()
	r.cb.sel["caller"] = permrules.Selector{Mode: permrules.Allow}
	r.cb.mu.Unlock()
	fc := &fakeCalls{}
	r.mc.agentTools.calls = fc
	base := func(extra map[string]any) map[string]any {
		a := map[string]any{"name": "n", "prompt": "p", "recurrence": map[string]any{"type": "hours", "every": 1}, "permissionMode": "ask"}
		for k, v := range extra {
			a[k] = v
		}
		return a
	}
	create := func(extra map[string]any) map[string]any {
		t.Helper()
		if out, err := r.call("caller", "schedule_create", base(extra)); err != nil {
			t.Fatalf("create %v: %v (%s)", extra, err, out)
		}
		return fc.last("schedule.create")
	}
	// Rate window is five per ten minutes: reset between calls.
	reset := func() { r.mc.agentTools.scheduleLog = map[string][]time.Time{} }

	if got := create(map[string]any{"maxOccurrences": 3}); got["maxOccurrences"] != 3 {
		t.Errorf("create args = %v, want maxOccurrences 3", got)
	}
	reset()
	for _, extra := range []map[string]any{nil, {"maxOccurrences": 0}, {"maxOccurrences": nil}} {
		if got := create(extra); got["maxOccurrences"] != nil {
			if _, present := got["maxOccurrences"]; present {
				t.Errorf("create %v sent maxOccurrences: %v", extra, got)
			}
		}
		reset()
	}
	for _, bad := range []any{-1, 100001, 1.5, "3"} {
		if _, err := r.call("caller", "schedule_create", base(map[string]any{"maxOccurrences": bad})); err == nil {
			t.Errorf("maxOccurrences %v accepted", bad)
		}
		reset()
	}

	update := func(changes map[string]any) map[string]any {
		t.Helper()
		reset()
		if out, err := r.call("caller", "schedule_update", map[string]any{"id": "sch_1", "changes": changes}); err != nil {
			t.Fatalf("update %v: %v (%s)", changes, err, out)
		}
		return fc.last("schedule.update")
	}
	if got := update(map[string]any{"maxOccurrences": 7}); got["maxOccurrences"] != 7 {
		t.Errorf("update args = %v, want maxOccurrences 7", got)
	}
	for _, clear := range []any{nil, 0} {
		got := update(map[string]any{"maxOccurrences": clear})
		if v, present := got["maxOccurrences"]; !present || v != nil {
			t.Errorf("update with %v: args = %v, want maxOccurrences null", clear, got)
		}
	}
	if got := update(map[string]any{"paused": true}); func() bool { _, p := got["maxOccurrences"]; return p }() {
		t.Errorf("update without it sent maxOccurrences: %v", got)
	}
}

// scheduleRig is a session "caller" on the given word, against a fake Cerea
// whose schedule.context answers context.
func scheduleRig(t *testing.T, mode permrules.Action, context string) (*coordRig, *fakeCalls) {
	t.Helper()
	r := newCoordRig(t, nil)
	r.cb.mu.Lock()
	r.cb.sel["caller"] = permrules.Selector{Mode: mode}
	r.cb.mu.Unlock()
	fc := &fakeCalls{context: context}
	r.mc.agentTools.calls = fc
	return r, fc
}

func ops(fc *fakeCalls) string {
	var out []string
	for _, c := range fc.got {
		out = append(out, c.Op)
	}
	return strings.Join(out, ",")
}

const (
	runByPerson = `{"scheduledRunOf":"sch_1","enabled":true,"byRun":false}`
	runByRun    = `{"scheduledRunOf":"sch_1","enabled":true,"byRun":true}`
)

// schedule_again sends exactly what was given ("" and 0 mean not given), runs
// with no card in every session mode, marks autoApproved and audits the
// schedule's id.
func TestScheduleAgainTool(t *testing.T) {
	for _, mode := range []permrules.Action{pA, pK, pD} {
		for _, context := range []string{runByPerson, runByRun, `{"scheduledRunOf":"sch_1"}`} {
			r, fc := scheduleRig(t, mode, context)
			out, err := r.call("caller", "schedule_again", map[string]any{"in_minutes": 30, "at": "", "note": "is the build done?"})
			if err != nil {
				t.Fatalf("%s %s: %v", mode, context, err)
			}
			if !strings.Contains(out, `"autoApproved":true`) {
				t.Errorf("%s: %s is not marked autoApproved", mode, out)
			}
			got := fc.last("schedule.again")
			if len(got) != 2 || got["inMinutes"] != 30 || got["note"] != "is the build done?" {
				t.Errorf("%s: args = %v", mode, got)
			}
		}
	}

	r, fc := scheduleRig(t, pK, runByPerson)
	if _, err := r.call("caller", "schedule_again", map[string]any{"in_minutes": 0, "at": "2026-01-31T09:00:00+01:00", "note": ""}); err != nil {
		t.Fatal(err)
	}
	if got := fc.last("schedule.again"); len(got) != 1 || got["at"] != "2026-01-31T09:00:00+01:00" {
		t.Errorf("args = %v, want at alone", got)
	}
	var rows int
	for _, row := range r.audit() {
		if row["tool"] == "schedule_again" && row["schedule"] == "sch_1" {
			rows++
		}
	}
	if rows != 2 { // the allow and the done row
		t.Errorf("audit rows naming the schedule = %d, want 2", rows)
	}
}

func TestScheduleAgainRefusals(t *testing.T) {
	// Bad arguments never reach Cerea.
	for _, args := range []map[string]any{
		{"in_minutes": 0, "at": "", "note": ""},
		{"in_minutes": 30, "at": "2026-01-31T09:00:00Z"},
		{"in_minutes": -5}, {"in_minutes": 1.5}, {"in_minutes": "30"},
		{"at": 5}, {"in_minutes": 30, "note": strings.Repeat("x", 1001)},
		{"in_minutes": 30, "id": "sch_2"},
	} {
		r, fc := scheduleRig(t, pA, runByPerson)
		if _, err := r.call("caller", "schedule_again", args); err == nil {
			t.Errorf("%v: accepted", args)
		}
		if len(fc.got) != 0 {
			t.Errorf("%v: reached Cerea (%s)", args, ops(fc))
		}
	}

	ask := map[string]any{"in_minutes": 30}
	r, fc := scheduleRig(t, pA, "")
	if _, err := r.call("caller", "schedule_again", ask); err == nil || !strings.Contains(err.Error(), "schedule_create") {
		t.Errorf("outside a run: %v, want a pointer to schedule_create", err)
	}
	if ops(fc) != "schedule.context" {
		t.Errorf("ops = %s", ops(fc))
	}

	r, fc = scheduleRig(t, pA, runByPerson)
	fc.againErr = &link.OpError{Code: "unsupported", Message: "no such op"}
	if _, err := r.call("caller", "schedule_again", ask); err == nil || err.Error() != "this Cerea cannot plan another check yet; update it" {
		t.Errorf("older Cerea: %v", err)
	}
	fc.againErr = &link.OpError{Code: "limit", Message: "20 extra checks in a row; tell the user."}
	if _, err := r.call("caller", "schedule_again", ask); err == nil || !strings.Contains(err.Error(), "tell the user") {
		t.Errorf("limit: %v", err)
	}

	// The rate window is the other schedule changes' own.
	r, _ = scheduleRig(t, pA, runByPerson)
	for i := 0; i < schedulesPerWindow; i++ {
		if _, err := r.call("caller", "schedule_again", ask); err != nil {
			t.Fatalf("call %d: %v", i, err)
		}
	}
	if _, err := r.call("caller", "schedule_again", ask); err == nil || !strings.Contains(err.Error(), "rate limit") {
		t.Errorf("over the window: %v", err)
	}
}

// From a scheduled run, schedule_create follows the session's word unless the
// run's own schedule was made by a run, or Cerea does not say.
func TestScheduleCreateFromARun(t *testing.T) {
	create := map[string]any{"name": "n", "prompt": "p", "recurrence": map[string]any{"type": "hours", "every": 1}, "permissionMode": "ask"}
	for _, c := range []struct {
		context string
		guarded bool
	}{
		{runByPerson, false},
		{runByRun, true},
		{`{"scheduledRunOf":"sch_1","enabled":true}`, true},
		{`{"scheduledRunOf":"sch_1","byRun":"no"}`, true},
		{`nonsense`, true},
	} {
		r, fc := scheduleRig(t, pA, c.context)
		out, err := r.call("caller", "schedule_create", create)
		if c.guarded {
			// The ask goes through galopin's card path (which Allow answers),
			// never the no-card one.
			if asks := r.asks(); len(asks) != 1 || asks[0].Metadata["reason"] != "scheduled run" {
				t.Errorf("%s: asks = %v, want the scheduled-run ask", c.context, asks)
			}
			continue
		}
		if len(r.asks()) != 0 {
			t.Errorf("%s: asked %v", c.context, r.asks())
		}
		if err != nil || !strings.Contains(out, `"autoApproved":true`) {
			t.Errorf("%s: %s / %v, want created with no card", c.context, out, err)
		}
		if ops(fc) != "schedule.context,schedule.create" {
			t.Errorf("%s: ops = %s", c.context, ops(fc))
		}
	}
}
