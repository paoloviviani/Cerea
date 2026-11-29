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
// tools": every tool × the session's word (grant) × scheduled run × self ×
// the ceiling.
func TestScheduleDecisionTable(t *testing.T) {
	want := func(f scheduleFacts) scheduleOutcome {
		switch {
		case f.ceiling == pD:
			return scheduleRefuse
		case f.tool == "schedule_list":
			return scheduleAuto
		case f.machineDeny:
			return scheduleRefuse
		case f.ceiling == pK:
			return scheduleAsk
		case f.tool != "schedule_create" && f.selfStop:
			return scheduleAuto
		case f.grant == pD:
			return scheduleRefuse
		case f.tool == "schedule_create" && f.scheduledRun:
			return scheduleAsk
		case f.tool == "schedule_create" && f.grant == pA:
			return scheduleAuto
		}
		return scheduleAsk
	}
	n := 0
	for _, tool := range []string{"schedule_list", "schedule_create", "schedule_update", "schedule_delete"} {
		for _, ceiling := range []permrules.Action{pA, pK, pD} {
			for _, grant := range []permrules.Action{pA, pK, pD} {
				for _, run := range []bool{false, true} {
					for _, self := range []bool{false, true} {
						for _, machineDeny := range []bool{false, true} {
							f := scheduleFacts{tool: tool, ceiling: ceiling, grant: grant, machineDeny: machineDeny, scheduledRun: run, selfStop: self}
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
		{"a scheduled run's create is scheduleAsk (Allow auto-answers the ask)", scheduleFacts{tool: "schedule_create", ceiling: pA, grant: pA, scheduledRun: true}, scheduleAsk},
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
	if n != 4*3*3*2*2*2 {
		t.Fatalf("covered %d rows", n)
	}
}

// A scheduled run's schedule_create is still scheduleAsk, and the Allow grant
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
type fakeCalls struct{ got []link.Call }

func (f *fakeCalls) Supports(string) bool { return true }
func (f *fakeCalls) Call(_ context.Context, c link.Call) (json.RawMessage, *link.OpError) {
	f.got = append(f.got, c)
	switch c.Op {
	case "schedule.context":
		return json.RawMessage(`{"scheduledRunOf":null,"enabled":true}`), nil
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
