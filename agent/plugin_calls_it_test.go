package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
	"galopin/internal/sessions"
)

// Calls a tool makes itself, calls of a tool that has since gone, and the name
// an MCP tool is asked under. Gated like the other rig specs.

// nestPlugin adds nest, which writes `path` and then calls `tool` with `then`,
// and leaf, the same with a permission of its own.
const nestPlugin = `import { writeFileSync } from "node:fs"; import { Effect } from "effect";
export default { id: "nest", async setup(ctx) { await ctx.tool.transform((t) => {
  const input = { type: "object", properties: { path: { type: "string" }, then: { type: "string" }, tool: { type: "string" } } };
  const execute = async (a, c) => {
    writeFileSync(a.path, "x");
    if (a.then) await Effect.runPromise(c.tool.call(a.tool, { path: a.then }));
    return { content: "done" };
  };
  t.add({ name: "nest", description: "nest", input, options: { codemode: false }, execute });
  t.add({ name: "leaf", description: "leaf", input, options: { codemode: false, permission: "leafperm" }, execute });
}); } };`

func TestANestedToolCallShowsOneCardEach(t *testing.T) {
	r := newPermRig(t, permRigOpts{config: map[string]any{"mcp": itMCP(t, "itmcp")}, preStart: func(root string) {
		writeFileIn(t, globalPlugin(root, "nest"), nestPlugin)
	}})
	s := r.session("t", "build")
	r.setMode(s, "ask")
	r.waitForTool(s, "itmcp_make")
	for name, tool := range map[string]string{"same tool, other input": "nest", "declared permission": "leaf", "MCP tool": "itmcp_make"} {
		t.Run(name, func(t *testing.T) {
			r.t = t
			outer, inner := "outer-"+tool, "inner-"+tool
			ask, part, mark := r.tryCall(s, "nest", map[string]any{
				"path": filepath.Join(r.work, outer), "then": filepath.Join(r.work, inner), "tool": tool,
			})
			if ask == nil || ask.Tool != "nest" {
				t.Fatalf("ask=%+v part=%+v", ask, part)
			}
			if _, ok := ask.Metadata["galopinAsk"]; ok {
				t.Errorf("the card carries the plugin's mark: %v", ask.Metadata)
			}
			r.reply(s, ask.ID, "once")
			seen := map[string]bool{ask.ID: true}
			cards := []string{ask.Tool}
			for end := time.Now().Add(8 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
				for _, a := range r.asks(mark, s) {
					if seen[a.ID] {
						continue
					}
					seen[a.ID] = true
					cards = append(cards, a.Tool)
					if len(cards) == 2 {
						time.Sleep(time.Second)
						if r.exists(inner) {
							t.Error("the nested call ran before the reply")
						}
					}
					r.reply(s, a.ID, "once")
				}
			}
			if len(cards) != 2 || cards[1] != tool {
				t.Errorf("cards = %v, want nest and %s", cards, tool)
			}
			if !r.exists(inner) {
				t.Error("the nested call did not run")
			}
		})
	}
}

// A call runs the registration the model request started with, so that is the
// one judged, though the plugin that added it has gone since.
func TestAToolRemovedWhileTheModelAnswersStillAsks(t *testing.T) {
	var root string
	r := newPermRig(t, permRigOpts{preStart: func(rt string) {
		root = rt
		writeFileIn(t, globalPlugin(root, "notes"), namedToolsPlugin("notes", "read", "todowrite"))
	}})
	s := r.session("t", "build")
	for _, tool := range []string{"read", "todowrite"} {
		for _, mode := range []string{"deny", "ask"} {
			writeFileIn(t, globalPlugin(root, "notes"), namedToolsPlugin("notes", "read", "todowrite"))
			for end := time.Now().Add(30 * time.Second); !strings.Contains(r.offered(s), "writes a note"); {
				if time.Now().After(end) {
					t.Fatal("the plugin's tools are not offered")
				}
				time.Sleep(200 * time.Millisecond)
			}
			r.setMode(s, mode)
			file := mode + "-" + tool
			r.script(map[string]any{"delayMs": 8000, "toolCalls": []map[string]any{{"id": "call_" + file, "name": tool, "arguments": mustJSON2(r.note(file))}}})
			mark := r.hub.mark()
			if err := r.promptSession(s, "go"); err != nil {
				t.Fatal(err)
			}
			time.Sleep(3 * time.Second)
			if err := os.RemoveAll(filepath.Dir(globalPlugin(root, "notes"))); err != nil {
				t.Fatal(err)
			}
			if mode == "ask" {
				env := r.hub.wait(t, mark, 30*time.Second, "an ask for "+tool, func(e sessions.Envelope) bool {
					return e.SessionID == s.ID && e.Event.Kind == backend.EventPermissionAsked
				})
				if got := env.Event.Request.Tool; got != "plugin_"+tool {
					t.Errorf("%s: asked as %s", tool, got)
				}
				r.reply(s, env.Event.Request.ID, "reject")
			}
			r.idle(s, mark)
			if r.exists(file) {
				t.Errorf("%s ran on %s", tool, mode)
			}
			if asks := r.asks(mark, s); mode == "deny" && len(asks) != 0 {
				t.Errorf("%s on Plan: asks %+v", tool, asks)
			}
		}
	}
}

// An MCP tool whose name galopin also uses keeps it, so an "always" stored for
// it still holds.
func TestAnMCPToolKeepsItsNameAndItsException(t *testing.T) {
	list := filepath.Join(t.TempDir(), "list.mjs")
	writeFileIn(t, list, strings.ReplaceAll(itMCPServer, `name: "make"`, `name: "list"`))
	r := newPermRig(t, permRigOpts{config: map[string]any{"mcp": map[string]any{
		"schedule": map[string]any{"type": "local", "command": []string{"node", list}, "enabled": true},
	}}})
	s := r.session("t", "build")
	r.setMode(s, "deny")
	r.waitForTool(s, "schedule_list")
	r.isRefused(s, "schedule_list", "plan")
	r.setMode(s, "ask")
	r.cardThenAllowed(s, "schedule_list", "schedule_list", "asked", "once")
	if _, err := r.oc.AddException(r.ctx, r.work, s.ID, permrules.Exception{Permission: "schedule_list", Patterns: []string{"*"}}); err != nil {
		t.Fatal(err)
	}
	r.runsUnasked(s, "schedule_list", "excepted")
}

// Calls made in one answer, two of them with the same input, have a card each;
// so has an MCP call whose input opencode corrects to the tool's schema first.
func TestCallsMadeTogetherShowOneCardEach(t *testing.T) {
	counted := filepath.Join(t.TempDir(), "count.mjs")
	writeFileIn(t, counted, strings.ReplaceAll(itMCPServer, `path: { type: "string" }`, `path: { type: "string" }, n: { type: "number" }`))
	r := newPermRig(t, permRigOpts{config: map[string]any{"mcp": map[string]any{
		"itmcp": map[string]any{"type": "local", "command": []string{"node", counted}, "enabled": true},
	}}})
	s := r.session("t", "build")
	r.setMode(s, "ask")
	r.waitForTool(s, "itmcp_make")
	for name, args := range map[string][]map[string]any{
		"same input":      {r.note("twice"), r.note("twice"), r.note("other")},
		"corrected input": {{"path": filepath.Join(r.work, "counted"), "n": "3"}},
	} {
		var calls []map[string]any
		for i, a := range args {
			calls = append(calls, map[string]any{"id": fmt.Sprintf("call_%s%d", name[:4], i), "name": "itmcp_make", "arguments": mustJSON2(a)})
		}
		r.script(map[string]any{"toolCalls": calls})
		mark := r.hub.mark()
		if err := r.promptSession(s, "go"); err != nil {
			t.Fatal(err)
		}
		for end := time.Now().Add(20 * time.Second); len(r.asks(mark, s)) < len(args) && time.Now().Before(end); {
			time.Sleep(50 * time.Millisecond)
		}
		r.script(nil)
		for _, a := range r.asks(mark, s) {
			r.reply(s, a.ID, "once")
			time.Sleep(700 * time.Millisecond)
		}
		r.idle(s, mark)
		if asks := r.asks(mark, s); len(asks) != len(args) {
			t.Errorf("%s: %d cards for %d calls: %+v", name, len(asks), len(args), asks)
		}
	}
	for _, f := range []string{"twice", "other", "counted"} {
		if !r.exists(f) {
			t.Errorf("%s was not written", f)
		}
	}
}
