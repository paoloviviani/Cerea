package opencode

// The constant "everything asks" floor (ADR 0097), the permission part of
// OPENCODE_CONFIG_CONTENT. It is written once per start of the process, from
// nothing a person can change per session, and it is what makes every tool
// call of every built-in agent, from its first call and in every child session,
// reach galopin as a permission.asked. Every other agent's calls reach it
// through galopin's permission plugin (floorplugin.go), which also covers these.
//
// Read from opencode v1.18.34 (agent/agent.ts) and re-run green on the pinned
// release (agent/packaging/opencode-version, 1.19.3; floor_it_test.go and the
// upgrade canaries, 2026-11-07), so the pin and the floor agree: the global `permission`
// config ("user") is merged LAST inside every built-in agent, so a bare `*: ask`
// also turns plan's `edit: deny`, explore's `"*": deny` and the hidden agents'
// `"*": deny` into asks (and un-hides their tools). A per-agent config block is
// merged after `user`, so the floor restates those denies there.
//
// The floor never names `task` or `todowrite` at the top level and never gives
// a subagent a literal `task` rule: task.ts only adds a child's own task and
// todowrite denies when the agent has no rule literally named so.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"

	"galopin/internal/permrules"
)

// rule is one entry of 2.x's ordered `permissions` array (last match wins).
type rule = map[string]string

func mk(action, resource, effect string) rule {
	return rule{"action": v2Action(action), "resource": resource, "effect": effect}
}

// floorKeys are the opencode permission keys the floor names at the top level
// besides `*`, so a lower config source that lists one of them after its own
// `*` cannot leave it allowed (mergeDeep keeps a key's first position).
var floorKeys = []string{
	"bash", "codesearch", "edit", "external_directory", "glob", "grep", "list",
	"lsp", "read", "skill", "webfetch", "websearch",
}

// probeKeys are what the live check evaluates for every agent: the floor's
// keys, galopin-visible internals and a made-up MCP tool key.
var probeKeys = append(append([]string(nil), floorKeys...), "task", "todowrite", "doom_loop", "galopin_probe_tool")

// builtinAgentFloor restates the denies of the built-in agents, by the shape
// their rules have in 2.3.0 (GET /api/agent; floor_it_test.go compares the two).
// A global `*: ask` is appended AFTER an agent's own default rules, so without
// this block it would turn plan's edit deny, explore's `*` deny and the hidden
// agents' denies into asks. Agent blocks come last.
func (b *Backend) builtinAgentFloor(denies map[string]bool) map[string]any {
	ask := func(k string) string {
		if denies[k] {
			return "deny"
		}
		return "ask"
	}
	hidden := map[string]any{"permissions": []rule{mk("*", "*", "deny")}}
	// The owner's own file denies are restated in every agent block too: the
	// global `*: ask` would otherwise beat a lower layer's deny.
	var denyBlock []rule
	for _, k := range floorKeys {
		if denies[k] {
			denyBlock = append(denyBlock, mk(k, "*", "deny"))
		}
	}
	planRules := []rule{mk("edit", "*", "deny"), mk("task", "general", "deny")}
	for _, d := range b.PlanDirs() {
		// galopin lets the plan file through on Plan (it asks).
		planRules = append(planRules, mk("edit", d+"/*", "ask"))
	}
	out := map[string]any{
		"plan": map[string]any{"permissions": planRules},
		"explore": map[string]any{"permissions": []rule{
			mk("*", "*", "deny"),
			mk("bash", "*", ask("bash")), mk("glob", "*", ask("glob")), mk("grep", "*", ask("grep")),
			mk("read", "*", ask("read")), mk("webfetch", "*", ask("webfetch")), mk("websearch", "*", ask("websearch")),
			mk("external_directory", "*", "ask"),
		}},
		// a general-purpose subagent neither asks the person questions nor
		// starts subagents of its own
		"general":    map[string]any{"permissions": []rule{mk("question", "*", "deny"), mk("task", "*", "deny")}},
		"compaction": hidden,
		"title":      hidden,
		"summary":    hidden,
	}
	if len(denyBlock) > 0 {
		out["build"] = map[string]any{"permissions": denyBlock}
		for _, name := range []string{"plan", "explore", "general"} {
			blk := out[name].(map[string]any)["permissions"].([]rule)
			for _, d := range denyBlock {
				if name == "plan" && d["action"] == "edit" {
					continue
				}
				blk = append(blk, d)
			}
			out[name] = map[string]any{"permissions": blk}
		}
	}
	return out
}

// floorContent is the OPENCODE_CONFIG_CONTENT permission part: the constant
// floor.
func (b *Backend) floorContent(denies map[string]bool) map[string]any {
	top := []rule{mk("*", "*", "ask")}
	for _, k := range floorKeys {
		if denies[k] {
			top = append(top, mk(k, "*", "deny"))
		} else {
			top = append(top, mk(k, "*", "ask"))
		}
	}
	// Code Mode (`execute`) would run the other tools from a script behind one
	// card; denying it lists them directly, so every call is its own ask.
	top = append(top, mk("execute", "*", "deny"))
	// opencode 2.3 runs every subagent in the background and has no switch for
	// it: a machine that does not allow background subagents gets no subagents
	// at all (fail closed).
	if !b.cfg.BackgroundSubagents {
		top = append(top, mk("task", "*", "deny"))
	}
	agents := b.builtinAgentFloor(denies)
	// "build" has no restated denies but is still an agent block: a repo's own
	// agents.build.permissions must not be able to loosen the floor.
	if _, ok := agents["build"]; !ok {
		agents["build"] = map[string]any{"permissions": []rule{}}
	}
	// Every built-in agent block is the whole top-level floor, then
	// the agent's own restated rules, then the machine's denies once more: an
	// agent's own `* ask` or `subagent * ask` can neither lead nor trail past them.
	tail := []rule{mk("execute", "*", "deny")}
	if !b.cfg.BackgroundSubagents {
		tail = append(tail, mk("task", "*", "deny"))
	}
	for _, k := range floorKeys {
		if denies[k] {
			tail = append(tail, mk(k, "*", "deny"))
		}
	}
	for name, v := range agents {
		blk, _ := v.(map[string]any)
		own, _ := blk["permissions"].([]rule)
		full := append(append(append([]rule{}, top...), own...), tail...)
		agents[name] = map[string]any{"permissions": full}
	}
	return map[string]any{"permissions": top, "agents": agents}
}

var builtinNames = map[string]bool{
	"build": true, "plan": true, "general": true, "explore": true,
	"compaction": true, "title": true, "summary": true,
}

// agentInfo is one agent as GET /api/agent reports it, rules in 1.x key names.
type agentInfo struct {
	Name       string
	Permission []permrules.Rule
}

// evalExact is opencode's evaluation for one key and pattern "*": the last rule
// that matches both, ask when none does.
func evalExact(rules []permrules.Rule, key string) permrules.Action {
	return permrules.Evaluate(rules, key, "*")
}

// Breach is one native allow found in an agent after the config floor: a call
// the agent would run unasked were it not for the permission plugin.
type Breach struct {
	Agent, Key string
}

// findBreaches evaluates every agent for the probe keys and reports each
// native allow, with an allow-listed exception for opencode's own truncation
// directory (which is pattern-level and never pattern "*").
func findBreaches(agents []agentInfo) []Breach {
	var out []Breach
	for _, a := range agents {
		for _, k := range probeKeys {
			if evalExact(a.Permission, k) == permrules.Allow {
				out = append(out, Breach{a.Name, k})
			}
		}
		// A pattern-level allow that is still the last word for its own
		// pattern (bash: {"git *": allow}) is a breach too. opencode's own
		// safe directories (external_directory, added after config) are not.
		for _, r := range a.Permission {
			if r.Action != permrules.Allow || r.Pattern == "*" || r.Permission == "external_directory" {
				continue
			}
			if permrules.Evaluate(a.Permission, r.Permission, r.Pattern) == permrules.Allow {
				out = append(out, Breach{a.Name, r.Permission + " " + r.Pattern})
			}
		}
	}
	return out
}

// floorConfig is OPENCODE_CONFIG_CONTENT: the floor merged over base (the
// pinned project-config content, or nothing).
//
// A 1.x `permission` object in base (the static block enroll wrote) is turned
// into 2.x rules and put BEFORE the floor's: the two spellings in one layer
// would otherwise leave their relative order to opencode's normaliser, and the
// floor must be the last word.
func (b *Backend) floorConfig(base map[string]any, denies map[string]bool) (string, error) {
	if base == nil {
		base = map[string]any{}
	}
	floor := b.floorContent(denies)
	var before []rule
	if p, ok := base["permission"].(map[string]any); ok {
		before = append(before, rulesFromV1Object(p)...)
		cp := make(map[string]any, len(base))
		for k, v := range base {
			if k != "permission" {
				cp[k] = v
			}
		}
		base = cp
	}
	if len(before) > 0 {
		floor["permissions"] = append(before, floor["permissions"].([]rule)...)
	}
	out := mergeConfig(base, floor)
	body, err := json.Marshal(out)
	return string(body), err
}

// rulesFromV1Object reads a 1.x permission object ({tool: "allow"} or
// {tool: {pattern: "allow"}}, keys in file order lost: sorted, with a tool's
// own `*` first) as 2.x rules.
func rulesFromV1Object(p map[string]any) []rule {
	keys := make([]string, 0, len(p))
	for k := range p {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var out []rule
	for _, k := range keys {
		switch v := p[k].(type) {
		case string:
			out = append(out, mk(k, "*", v))
		case map[string]any:
			pats := make([]string, 0, len(v))
			for pat := range v {
				pats = append(pats, pat)
			}
			sort.SliceStable(pats, func(i, j int) bool { return pats[i] == "*" && pats[j] != "*" })
			for _, pat := range pats {
				if eff, ok := v[pat].(string); ok {
					out = append(out, mk(k, pat, eff))
				}
			}
		}
	}
	return out
}

// agentEntriesWithFloor is agentEntries, repeated until the floor's own marker
// shows on the build agent of the server's own location. A location that has just opened
// (or reopened after a restart) answers with the agents loaded so far, and that
// partial answer, the built-ins before the galopin-owned config layer arrives,
// can hold still for longer than agentEntries' two-equal-answers test waits, so
// only the marker proves the answer is complete. The wait is bounded: one that
// never shows it (the floor is not in force there) is judged as read.
func (b *Backend) agentEntriesWithFloor(ctx context.Context) ([]map[string]any, error) {
	var entries []map[string]any
	var err error
	for attempt := 0; attempt < 40; attempt++ {
		entries, err = b.agentEntries(ctx, "")
		if err != nil || hasFloorMarker(entries) {
			break
		}
		b.forgetAgentRules()
		select {
		case <-ctx.Done():
			attempt = 40
		case <-time.After(250 * time.Millisecond):
		}
	}
	return entries, err
}

// checkFloor reports what the config floor, the second layer, would not stop on
// its own: a built-in agent that still allows something (a release that changed
// one). The permission plugin makes it ask all the same. Saved approvals are
// reported and removed.
func (b *Backend) checkFloor(ctx context.Context) {
	// The agents list is partial while the location loads: read until the floor's own
	// marker (Code Mode denied, written only by floorContent) shows on the build agent.
	entries, err := b.agentEntriesWithFloor(ctx)
	if err != nil {
		b.cfg.Logf("opencode: could not read the agents to check the permission floor: %v", err)
		return
	}
	var agents []agentInfo
	for _, e := range entries {
		if name := getStr(e, "id", "name"); builtinNames[name] {
			agents = append(agents, agentInfo{Name: name, Permission: rulesFromV2(getSlice(e, "permissions"))})
		}
	}
	var names []string
	for _, br := range findBreaches(agents) {
		names = append(names, br.Agent+":"+br.Key)
	}
	if len(names) > 0 {
		b.cfg.Logf("opencode: the built-in agents' config still allows %s (galopin's permission plugin asks all the same)", strings.Join(names, ", "))
	}
	// A saved approval is a project-wide standing allow that sits beneath galopin's selector and
	// the machine's ceiling: report it and remove it. The session list teaches the directories.
	_, _ = b.ListSessions(ctx, "")
	names = append(names, b.dropSavedApprovals(ctx)...)
	b.perm.floorMu.Lock()
	b.perm.floorBreaches = names
	b.perm.floorMu.Unlock()
}

// FloorBreaches is the start check's findings: "agent:key" for a built-in agent
// whose config still allows something, "saved:…" for a removed saved approval.
func (b *Backend) FloorBreaches() []string {
	b.perm.floorMu.Lock()
	defer b.perm.floorMu.Unlock()
	return append([]string(nil), b.perm.floorBreaches...)
}

// fileDenies are the keys the galopin-owned opencode.json (OPENCODE_CONFIG)
// denies outright: the owner's own deny stands under the floor, which would
// otherwise turn it into an ask.
func fileDenies(path string) map[string]bool {
	out := map[string]bool{}
	if path == "" {
		return out
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return out
	}
	var cfg struct {
		Permission  map[string]any   `json:"permission"`
		Permissions []map[string]any `json:"permissions"`
	}
	if json.Unmarshal(raw, &cfg) != nil {
		return out
	}
	for _, k := range floorKeys {
		if v, ok := cfg.Permission[k].(string); ok && v == "deny" {
			out[k] = true
		}
	}
	for _, r := range cfg.Permissions {
		if getStr(r, "effect") == "deny" && getStr(r, "resource") == "*" {
			if k := v1Name(getStr(r, "action")); k != "*" {
				out[k] = true
			}
		}
	}
	return out
}

// floorConfigFor is floorConfig for a Config without a running Backend
// (childEnv also serves `galopin launch opencode`).
func floorConfigFor(cfg Config, base map[string]any, denies map[string]bool) (string, error) {
	return (&Backend{cfg: cfg}).floorConfig(base, denies)
}

// hasFloorMarker reports whether the build agent carries the floor's execute deny.
func hasFloorMarker(entries []map[string]any) bool {
	for _, e := range entries {
		if getStr(e, "id", "name") != "build" {
			continue
		}
		for _, r := range asMaps(getSlice(e, "permissions")) {
			if getStr(r, "action") == "execute" && getStr(r, "effect") == "deny" {
				return true
			}
		}
	}
	return false
}

// dropSavedApprovals lists opencode's saved ("always") approvals in every known directory and
// deletes them, returning one "saved:<action> <resource>" entry for each. galopin never asks
// opencode to save one (it answers once), so any present came from elsewhere.
func (b *Backend) dropSavedApprovals(ctx context.Context) []string {
	var out []string
	for _, dir := range append([]string{""}, b.asm.seenDirs()...) {
		var saved []any
		if err := b.doData(ctx, http.MethodGet, withLoc("/api/permission/saved", dir), nil, &saved); err != nil {
			continue
		}
		for _, m := range asMaps(saved) {
			out = append(out, "saved:"+v1Name(getStr(m, "action"))+" "+getStr(m, "resource"))
			if id := getStr(m, "id"); id != "" {
				if err := b.doJSON(ctx, http.MethodDelete, "/api/permission/saved/"+url.PathEscape(id), nil, nil); err != nil {
					b.cfg.Logf("opencode: could not remove the saved approval %s: %v", id, err)
				}
			}
		}
	}
	if len(out) > 0 {
		b.cfg.Logf("opencode: removed saved approvals (they would bypass the selector and the ceiling): %s", strings.Join(out, ", "))
	}
	return out
}
