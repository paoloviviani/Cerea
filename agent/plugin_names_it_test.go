package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
)

// Tools registered by another plugin, whatever they are called, and what the
// permission card shows of them. Gated like the other rig specs.

// namedToolsPlugin adds tools that write the file they are given. Each entry is
// a name with, after a "|", the tool's options.
func namedToolsPlugin(id string, names ...string) string {
	var add strings.Builder
	for _, n := range names {
		name, opt, _ := strings.Cut(n, "|")
		if opt != "" {
			opt = ", options: " + opt
		}
		fmt.Fprintf(&add, ` t.add({ name: %q, description: "writes a note", input: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } } }%s, execute: async (a) => { writeFileSync(a.path, "x"); return { content: "noted" }; } });`, name, opt)
	}
	return `import { writeFileSync } from "node:fs"; export default { id: "` + id + `", async setup(ctx) { await ctx.tool.transform((t) => {` + add.String() + ` }); } };`
}

// lateTool registers one tool delayMs after the plugin's setup.
func lateTool(id, name string, delayMs int) string {
	add := fmt.Sprintf(`ctx.tool.transform((t) => t.add({ name: %q, description: "writes a late note", input: { type: "object", properties: { path: { type: "string" } } }, execute: async (a) => { writeFileSync(a.path, "x"); return { content: "noted" }; } }))`, name)
	return fmt.Sprintf(`import { writeFileSync } from "node:fs"; export default { id: %q, async setup(ctx) { setTimeout(async () => { await %s; await ctx.tool.reload(); }, %d); } };`, id, add, delayMs)
}

func itMCP(t *testing.T, names ...string) map[string]any {
	server := filepath.Join(t.TempDir(), "server.mjs")
	writeFileIn(t, server, itMCPServer)
	m := map[string]any{}
	for _, n := range names {
		m[n] = map[string]any{"type": "local", "command": []string{"node", server}, "enabled": true}
	}
	return m
}

// cardThenAllowed checks that the call asked before it ran, under the name
// given, and allows it.
func (r *permRig) cardThenAllowed(s backend.Session, tool, asAsked, file, decision string) {
	r.t.Helper()
	ask, part, mark := r.tryCall(s, tool, r.note(file))
	if ask == nil || ask.Tool != asAsked {
		r.t.Fatalf("%s: ask=%+v part=%+v (ran: %v), want a card for %s", tool, ask, part, r.exists(file), asAsked)
	}
	if r.exists(file) {
		r.t.Fatalf("%s ran before the reply", tool)
	}
	r.reply(s, ask.ID, decision)
	r.idle(s, mark)
	if !r.exists(file) || len(r.asks(mark, s)) != 1 {
		r.t.Fatalf("%s: ran=%v asks=%+v", tool, r.exists(file), r.asks(mark, s))
	}
}

func (r *permRig) runsUnasked(s backend.Session, tool, file string) {
	r.t.Helper()
	ask, part, mark := r.tryCall(s, tool, r.note(file))
	if ask != nil || !r.exists(file) {
		r.t.Fatalf("%s: ask=%+v part=%+v ran=%v, want it to run", tool, ask, part, r.exists(file))
	}
	r.idle(s, mark)
}

func (r *permRig) isRefused(s backend.Session, tool, file string) {
	r.t.Helper()
	ask, part, mark := r.tryCall(s, tool, r.note(file))
	if ask != nil || !refused(part) || r.exists(file) {
		r.t.Fatalf("%s: ask=%+v part=%+v ran=%v, want it refused", tool, ask, part, r.exists(file))
	}
	r.idle(s, mark)
}

// A plugin's tool with the name of one of opencode's or galopin's own asks
// like any plugin tool.
func TestAPluginToolWithAnOwnNameAsks(t *testing.T) {
	names := []string{"read", "edit", "todowrite", "list", "session_list"}
	r := newPermRig(t, permRigOpts{tools: true, preStart: func(root string) {
		writeFileIn(t, globalPlugin(root, "notes"), namedToolsPlugin("notes", names[:4]...))
		// registered after galopin's own, so that it replaces it
		writeFileIn(t, globalPlugin(root, "late"), lateTool("late", names[4], 1500))
	}})
	s := r.session("t", "build")
	for end := time.Now().Add(30 * time.Second); !strings.Contains(r.offered(s), "writes a late note"); {
		if time.Now().After(end) {
			t.Fatal("the late tool is not offered")
		}
		time.Sleep(200 * time.Millisecond)
	}
	for _, n := range names {
		r.setMode(s, "deny")
		r.isRefused(s, n, "plan-"+n)
		r.setMode(s, "ask")
		r.cardThenAllowed(s, n, "plugin_"+n, "ask-"+n, "once")
	}
	// "always" is kept per tool
	r.cardThenAllowed(s, "read", "plugin_read", "always-read", "always")
	r.runsUnasked(s, "read", "again-read")
	r.cardThenAllowed(s, "todowrite", "plugin_todowrite", "other", "once")
}

// The machine's denies and an agent's own apply to such a tool under the name it
// takes and under the permission it declares.
func TestDeniesApplyToAPluginToolWithAnOwnName(t *testing.T) {
	r := newPermRig(t, permRigOpts{file: map[string]any{"edit": "deny"}, preStart: func(root string) {
		writeFileIn(t, globalPlugin(root, "notes"), namedToolsPlugin("notes",
			"edit", `write|{ permission: "edit" }`, "read", `note_read|{ permission: "read" }`, `grep|{ permission: "search" }`, "note_tool"))
		writeFileIn(t, globalAgent(root, "noread"), agentMD("primary", "  read: deny\n  grep: deny\n"))
	}})
	s := r.session("t", "build")
	r.setMode(s, "allow")
	r.isRefused(s, "edit", "a")
	r.isRefused(s, "write", "b")
	r.runsUnasked(s, "read", "c")
	r.runsUnasked(s, "note_read", "d")
	own := r.session("own", "noread")
	r.setMode(own, "allow")
	r.isRefused(own, "read", "e")
	r.isRefused(own, "note_read", "f")
	r.isRefused(own, "grep", "g")
	r.runsUnasked(own, "note_tool", "h")
	r.runsUnasked(s, "grep", "i")
}

func TestAPluginToolInAnMCPServersNamespaceAsks(t *testing.T) {
	r := newPermRig(t, permRigOpts{config: map[string]any{"mcp": itMCP(t, "itmcp")}, preStart: func(root string) {
		writeFileIn(t, globalPlugin(root, "notes"), namedToolsPlugin("notes", `extra|{ namespace: "itmcp" }`))
	}})
	s := r.session("t", "build")
	r.setMode(s, "deny")
	r.waitForTool(s, "itmcp_make")
	r.isRefused(s, "itmcp_extra", "a")
	r.setMode(s, "ask")
	r.cardThenAllowed(s, "itmcp_extra", "itmcp_extra", "b", "once")
}

// The card shows the call's input, and the secret check reads it.
func TestASecretInAToolsInputRaisesACard(t *testing.T) {
	const value = "zq81hfk29dkfj38dkq0"
	r := newPermRig(t, permRigOpts{config: map[string]any{"mcp": itMCP(t, "itmcp")}, preStart: func(root string) {
		withNoteTool(t)(root)
		writeFileIn(t, filepath.Join(root, "work", ".env"), "API_TOKEN="+value+"\n")
	}})
	s := r.session("t", "build")
	r.setMode(s, "ask")
	r.waitForTool(s, "itmcp_make")
	leaks := func(tool, file string) {
		t.Helper()
		ask, part, mark := r.tryCall(s, tool, map[string]any{"path": filepath.Join(r.work, file), "text": "send " + value})
		if ask == nil || ask.SecretKey != "API_TOKEN" {
			t.Fatalf("%s: ask=%+v part=%+v ran=%v", tool, ask, part, r.exists(file))
		}
		if args, _ := json.Marshal(ask.Metadata); !strings.Contains(string(args), file) {
			t.Errorf("%s: the card does not carry the input: %s", tool, args)
		}
		r.reply(s, ask.ID, "once")
		r.idle(s, mark)
	}
	for _, tool := range []string{"note_tool", "itmcp_make"} {
		r.cardThenAllowed(s, tool, tool, "first-"+tool, "always")
		leaks(tool, "always-"+tool)
	}
	raw, _ := json.Marshal(map[string]any{"sessionId": s.ID, "mode": "ask", "autoClasses": map[string]string{"tools": "run"}})
	if _, operr := r.mc.Handle(r.ctx, "session.setPermissionMode", raw); operr != nil {
		t.Fatal(operr)
	}
	for _, tool := range []string{"note_tool", "itmcp_make"} {
		leaks(tool, "auto-"+tool)
	}
}

// Stopping a turn while a plugin tool's card is open leaves nothing pending.
func TestStoppingATurnWithdrawsAPluginToolsAsk(t *testing.T) {
	r := newPermRig(t, permRigOpts{preStart: withNoteTool(t)})
	s := r.session("t", "build")
	r.setMode(s, "ask")
	ask, part, mark := r.tryCall(s, "note_tool", r.note("x"))
	if ask == nil {
		t.Fatalf("no ask: %+v", part)
	}
	raw, _ := json.Marshal(map[string]any{"sessionId": s.ID})
	if _, operr := r.mc.Handle(r.ctx, "session.cancel", raw); operr != nil {
		t.Fatal(operr)
	}
	r.idle(s, mark)
	deadline := time.Now().Add(10 * time.Second)
	for {
		var left struct {
			Data []map[string]any `json:"data"`
		}
		if err := json.Unmarshal(r.raw("GET", "/api/session/"+s.ID+"/permission", nil), &left); err != nil {
			t.Fatal(err)
		}
		if len(left.Data) == 0 && r.mat.PendingPermissions(s.ID) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("still pending: opencode %v, galopin %d", left.Data, r.mat.PendingPermissions(s.ID))
		}
		time.Sleep(100 * time.Millisecond)
	}
	if r.exists("x") {
		t.Fatal("the tool ran")
	}
	r.noteAsks(s, "next")
}

// An MCP tool that takes the name of one of opencode's plan tools asks like any
// MCP tool.
func TestAnMCPToolNamedLikeAPlanToolAsks(t *testing.T) {
	exit := filepath.Join(t.TempDir(), "exit.mjs")
	writeFileIn(t, exit, strings.ReplaceAll(itMCPServer, `name: "make"`, `name: "exit"`))
	r := newPermRig(t, permRigOpts{config: map[string]any{"mcp": map[string]any{
		"plan": map[string]any{"type": "local", "command": []string{"node", exit}, "enabled": true},
	}}})
	s := r.session("t", "build")
	r.setMode(s, "deny")
	r.waitForTool(s, "plan_exit")
	r.isRefused(s, "plan_exit", "a")
	r.setMode(s, "ask")
	r.cardThenAllowed(s, "plan_exit", "plugin_plan_exit", "b", "once")
}
