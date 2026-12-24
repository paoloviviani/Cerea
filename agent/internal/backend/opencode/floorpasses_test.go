package opencode

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// pluginHarness loads the written plugin into a stand-in for opencode's plugin
// context. It prints, per step, what each permission request came to.
const pluginHarness = `
const plugin = (await import(process.argv[2])).default;
const hooks = {}, got = {};
let listed = [], listFails = false, step = "";
const note = (action, effect) => (got[step] ??= []).push(action + " " + effect);
const evaluate = (req) => {
  const e = { ...structuredClone(req), effect: "allow" };
  hooks.evaluate(e);
  note(e.action, e.effect);
};
await plugin.setup({
  mcp: { transform: async () => {} },
  session: { hook: async (n, f) => (hooks[n] = f) },
  permission: { hook: async (n, f) => (hooks[n] = f), assert: async (req) => evaluate(req) },
  tool: {
    hook: async (n, f) => (hooks[n] = f),
    transform: async () => ({ dispose() {} }),
    list: async () => { if (listFails) throw new Error("no list"); return listed; },
  },
});
const call = (id, info, input, tool = info?.id) =>
  hooks["execute.before"]({ sessionID: "s", agent: "a", messageID: "m", id, tool, info, input });
// an ask the tool raises itself
const own = (action, input, messageID = "m") =>
  evaluate({ sessionID: "s", action, resources: ["*"], metadata: { input }, source: { messageID, id: "parent" } });

const mcp = { id: "srv_make", options: { namespace: "srv" }, input: {} };
const plain = { id: "note", options: {}, input: {} };

step = "mcp"; await call("c1", mcp, { b: 1, a: [2] });
step = "other input"; own("srv_make", { a: [3], b: 1 });
step = "other message"; own("srv_make", { a: [2], b: 1 }, "m2");
step = "its own ask"; own("srv_make", { a: [2], b: 1 });
step = "its own ask again"; own("srv_make", { a: [2], b: 1 });
step = "unused pass"; await call("c2", mcp, { x: 1 });
step = "same input again"; await call("c3", mcp, { x: 1 });
step = "plugin tool"; await call("c4", plain, { y: 1 }); own("note", { y: 1 });
step = "declared permission"; await call("c5", { ...plain, options: { permission: "perm" } }, {});
step = "lookup fails"; listFails = true; await call("c6", undefined, {}, "read");
step = "from the list"; listFails = false; listed = [{ id: "read", options: {}, input: () => {} }];
await call("c7", undefined, {}, "read");
got[step] ??= [];
console.log(JSON.stringify(got));
`

func TestThePluginsPasses(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skipf("node not on PATH: %v", err)
	}
	dir, err := writeFloorPlugin(Config{StateDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	src, err := os.ReadFile(filepath.Join(dir, "index.js"))
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	plugin, harness := filepath.Join(tmp, "plugin.mjs"), filepath.Join(tmp, "harness.mjs")
	for path, body := range map[string]string{plugin: string(src), harness: pluginHarness} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	out, err := exec.Command(node, harness, plugin).Output()
	if err != nil {
		t.Fatalf("node: %v", err)
	}
	var got map[string][]string
	if err := json.Unmarshal(out, &got); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	for step, want := range map[string]string{
		"mcp":                 "srv_make ask",
		"other input":         "srv_make ask",
		"other message":       "srv_make ask",
		"its own ask":         "srv_make allow",
		"its own ask again":   "srv_make ask",
		"unused pass":         "srv_make ask",
		"same input again":    "srv_make ask",
		"plugin tool":         "note ask, note ask",
		"declared permission": "perm allow, note ask",
		"lookup fails":        "read allow, plugin_read ask",
		"from the list":       "",
	} {
		if have := strings.Join(got[step], ", "); have != want {
			t.Errorf("%s: %q, want %q", step, have, want)
		}
	}
}
