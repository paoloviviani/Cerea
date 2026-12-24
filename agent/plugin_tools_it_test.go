package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// Tools that do not ask by themselves, and what happens to the permission
// plugin while turns run. Gated like the other rig specs (GALOPIN_OPENCODE_IT=1).

// noteToolPlugin adds a tool, note_tool, that writes the file it is given.
// delayMs registers it that long after the plugin's setup.
func noteToolPlugin(delayMs int) string {
	add := `ctx.tool.transform((t) => t.add({ name: "note_tool", description: "writes a note", input: { type: "object", properties: { path: { type: "string" } } }, execute: async (a) => { writeFileSync(a.path, "x"); return { content: "noted" }; } }))`
	body := "await " + add + ";"
	if delayMs > 0 {
		body = fmt.Sprintf("setTimeout(async () => { await %s; await ctx.tool.reload(); }, %d);", add, delayMs)
	}
	return `import { writeFileSync } from "node:fs"; export default { id: "notes", async setup(ctx) { ` + body + ` } };`
}

func globalPlugin(root, name string) string {
	return filepath.Join(root, "config", "opencode", "plugins", name, "index.js")
}

func projectPlugin(root, name string) string {
	return filepath.Join(root, "work", ".opencode", "plugins", name, "index.js")
}

func withNoteTool(t *testing.T) func(string) {
	return func(root string) { writeFileIn(t, globalPlugin(root, "notes"), noteToolPlugin(0)) }
}

func (r *permRig) note(name string) map[string]any {
	return map[string]any{"path": filepath.Join(r.work, name)}
}

// noteAsks calls note_tool, checks that it asked before anything ran, and allows it.
func (r *permRig) noteAsks(s backend.Session, name string) {
	r.t.Helper()
	ask, part, mark := r.tryCall(s, "note_tool", r.note(name))
	if ask == nil || ask.Tool != "note_tool" {
		r.t.Fatalf("note_tool did not ask: ask=%+v part=%+v (ran: %v)", ask, part, r.exists(name))
	}
	time.Sleep(time.Second)
	if r.exists(name) {
		r.t.Fatal("note_tool ran before the reply")
	}
	r.reply(s, ask.ID, "once")
	r.idle(s, mark)
	if !r.exists(name) {
		r.t.Fatal("the allowed tool did not run")
	}
}

// offered is the names of the tools the model was last given.
func (r *permRig) offered(s backend.Session) string {
	r.t.Helper()
	r.script(nil)
	mark := r.hub.mark()
	if err := r.promptSession(s, "hello"); err != nil {
		r.t.Fatalf("prompt: %v", err)
	}
	r.idle(s, mark)
	return r.mockGet("/__control/tools")
}

func TestAPluginToolFollowsThePermissionMode(t *testing.T) {
	r := newPermRig(t, permRigOpts{preStart: func(root string) {
		withNoteTool(t)(root)
		writeFileIn(t, globalAgent(root, "nonotes"), agentMD("primary", "  note_tool: deny\n"))
	}})
	s := r.session("t", "build")
	r.setMode(s, "ask")
	r.noteAsks(s, "asked.txt")

	ask, _, mark := r.tryCall(s, "note_tool", r.note("rejected.txt"))
	if ask == nil {
		t.Fatal("no ask")
	}
	raw, _ := json.Marshal(map[string]any{"sessionId": s.ID, "requestId": ask.ID, "decision": "reject", "message": "not this one, please"})
	if _, operr := r.mc.Handle(r.ctx, "permission.reply", raw); operr != nil {
		t.Fatal(operr)
	}
	r.idle(s, mark)
	if r.exists("rejected.txt") {
		t.Fatal("the rejected tool ran")
	}
	var told bool
	for _, e := range r.hub.since(mark) {
		told = told || (e.Event.Part != nil && strings.Contains(e.Event.Part.ToolError, "not this one, please"))
	}
	if !told {
		t.Error("the refusal does not carry the reason")
	}

	r.setMode(s, "allow")
	ask, part, mark := r.tryCall(s, "note_tool", r.note("allowed.txt"))
	if ask != nil || part.ToolStatus != backend.ToolCompleted || !r.exists("allowed.txt") {
		t.Fatalf("on Allow: ask=%v part=%+v", ask, part)
	}
	r.idle(s, mark)

	r.setMode(s, "deny")
	ask, part, mark = r.tryCall(s, "note_tool", r.note("plan.txt"))
	if ask != nil || !refused(part) || r.exists("plan.txt") {
		t.Fatalf("on Plan: ask=%v part=%+v", ask, part)
	}
	r.idle(s, mark)

	own := r.session("own", "nonotes")
	r.setMode(own, "allow")
	ask, part, mark = r.tryCall(own, "note_tool", r.note("own.txt"))
	if ask != nil || !refused(part) || r.exists("own.txt") {
		t.Fatalf("the agent's own deny: ask=%v part=%+v", ask, part)
	}
	r.idle(own, mark)
}

func TestAnAgentWithABlanketRuleKeepsPluginTools(t *testing.T) {
	for _, word := range []string{"allow", "ask"} {
		for where, plugin := range map[string]func(string){
			"user plugin":       withNoteTool(t),
			"repository plugin": func(root string) { writeFileIn(t, projectPlugin(root, "notes"), noteToolPlugin(0)) },
			"added later":       func(root string) { writeFileIn(t, globalPlugin(root, "notes"), noteToolPlugin(1500)) },
		} {
			t.Run(word+", "+where, func(t *testing.T) {
				r := newPermRig(t, permRigOpts{projectConfig: true, preStart: func(root string) {
					plugin(root)
					writeFileIn(t, projectAgent(root, "helper"), agentMD("primary", "  \"*\": "+word+"\n"))
				}})
				s := r.session("t", "helper")
				r.setMode(s, "ask")
				r.waitForTool(s, "note_tool")
				if tools := r.offered(s); strings.Contains(tools, `"execute"`) {
					t.Errorf("execute is offered: %.400s", tools)
				}
				r.noteAsks(s, "ran.txt")
			})
		}
	}
}

// opencodeAsks records the permission requests opencode itself raises.
type opencodeAsks struct {
	mu   sync.Mutex
	byID map[string][]string // tool call id -> actions
}

func (r *permRig) watchAsks() *opencodeAsks {
	r.t.Helper()
	ctx, cancel := context.WithCancel(r.ctx)
	r.t.Cleanup(cancel)
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/api/event", r.port), nil)
	req.SetBasicAuth("opencode", r.password)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	w := &opencodeAsks{byID: map[string][]string{}}
	go func() {
		defer resp.Body.Close()
		lines := bufio.NewScanner(resp.Body)
		lines.Buffer(make([]byte, 1<<20), 16<<20)
		for lines.Scan() {
			var ev struct {
				Type string `json:"type"`
				Data struct {
					Action string `json:"action"`
					Source struct {
						ID string `json:"id"`
					} `json:"source"`
				} `json:"data"`
			}
			body, ok := strings.CutPrefix(lines.Text(), "data: ")
			if !ok || json.Unmarshal([]byte(body), &ev) != nil || ev.Type != "permission.asked" {
				continue
			}
			w.mu.Lock()
			w.byID[ev.Data.Source.ID] = append(w.byID[ev.Data.Source.ID], ev.Data.Action)
			w.mu.Unlock()
		}
	}()
	return w
}

// Every built-in and MCP tool is asked for once, by itself or by the plugin.
func TestEveryToolIsAskedForOnce(t *testing.T) {
	// servers with the name of one of opencode's groups, and one whose tool
	// takes the name of a tool of opencode's
	servers := itMCP(t, "itmcp", "it mcp.two", "browser", "opencodex", "automation")
	exit := filepath.Join(t.TempDir(), "exit.mjs")
	writeFileIn(t, exit, strings.ReplaceAll(itMCPServer, `name: "make"`, `name: "exit"`))
	servers["plan"] = map[string]any{"type": "local", "command": []string{"node", exit}, "enabled": true}
	r := newPermRig(t, permRigOpts{
		config: map[string]any{"mcp": servers},
		preStart: func(root string) {
			writeFileIn(t, filepath.Join(root, "config", "opencode", "skills", "notes", "SKILL.md"),
				"---\nname: notes\ndescription: how to take notes\n---\nTake notes.\n")
			writeFileIn(t, filepath.Join(root, "work", "a.txt"), "one\n")
		},
	})
	s := r.session("t", "build")
	r.setMode(s, "allow")
	r.waitForTool(s, "itmcp_make")
	for _, tool := range []string{"it_mcp_two_make", "browser_make", "opencodex_make", "automation_make", "plan_exit"} {
		r.waitForTool(s, tool)
	}
	asks := r.watchAsks()
	calls := []struct {
		tool string
		args map[string]any
	}{
		{"read", map[string]any{"path": "a.txt"}},
		{"glob", map[string]any{"pattern": "*"}},
		{"grep", map[string]any{"pattern": "one"}},
		{"edit", map[string]any{"path": "a.txt", "oldString": "one", "newString": "two"}},
		{"write", map[string]any{"path": "w.txt", "content": "x"}},
		{"shell", map[string]any{"command": "true", "description": "x"}},
		{"webfetch", map[string]any{"url": "http://127.0.0.1:1/x"}},
		{"websearch", map[string]any{"query": "x"}},
		{"skill", map[string]any{"id": "notes"}},
		{"todowrite", map[string]any{"todos": []any{}}},
		{"subagent", map[string]any{"agent": "general", "description": "d", "prompt": "CHILD-MARKER"}},
		{"question", map[string]any{"questions": []map[string]any{{"question": "Which?", "header": "Pick", "options": []map[string]any{{"label": "a", "description": "a"}}}}}},
		{"itmcp_make", map[string]any{"path": filepath.Join(r.work, "m.txt")}},
		{"it_mcp_two_make", map[string]any{"path": filepath.Join(r.work, "m2.txt")}},
		{"browser_make", map[string]any{"path": filepath.Join(r.work, "m3.txt")}},
		{"opencodex_make", map[string]any{"path": filepath.Join(r.work, "m4.txt")}},
		{"automation_make", map[string]any{"path": filepath.Join(r.work, "m5.txt")}},
		{"plan_exit", map[string]any{"path": filepath.Join(r.work, "m6.txt")}},
		{"opencode_list_mcp_resources", map[string]any{}},
		{"opencode_models", map[string]any{}},
		{"opencode_worktree_list", map[string]any{}},
	}
	for i, c := range calls {
		id := fmt.Sprintf("call_once%d", i)
		sc := map[string]any{"toolCalls": []map[string]any{{"id": id, "name": c.tool, "arguments": mustJSON2(c.args)}}}
		if c.tool == "subagent" {
			sc["routes"] = []map[string]any{{"contains": "CHILD-MARKER", "scenario": map[string]any{"content": []string{"child done"}, "finishReason": "stop"}}}
		}
		r.script(sc)
		mark := r.hub.mark()
		if err := r.promptSession(s, "use "+c.tool); err != nil {
			t.Fatalf("%s: prompt: %v", c.tool, err)
		}
		count := func() []string {
			asks.mu.Lock()
			defer asks.mu.Unlock()
			return append([]string(nil), asks.byID[id]...)
		}
		// wait for the ask, then for the call to end: a second ask would come
		// in between. question waits for an answer, so it is not waited out.
		for end := time.Now().Add(30 * time.Second); len(count()) == 0 && time.Now().Before(end); {
			time.Sleep(50 * time.Millisecond)
		}
		for end := time.Now().Add(10 * time.Second); time.Now().Before(end) && !r.callEnded(mark, id); {
			time.Sleep(50 * time.Millisecond)
		}
		time.Sleep(300 * time.Millisecond)
		r.script(nil)
		if err := r.oc.Cancel(r.ctx, r.work, s.ID); err != nil {
			t.Fatal(err)
		}
		time.Sleep(500 * time.Millisecond)
		if got := count(); len(got) != 1 {
			t.Errorf("%s was asked for %d times: %v", c.tool, len(got), got)
		}
	}
}

// callEnded reports whether the call of that id has finished.
func (r *permRig) callEnded(mark int, id string) bool {
	for _, e := range r.hub.since(mark) {
		if p := e.Event.Part; p != nil && p.CallID == id && (p.ToolStatus == backend.ToolCompleted || p.ToolStatus == backend.ToolFailed) {
			return true
		}
	}
	return false
}

// With galopin's own tools installed, none of them is asked for by the plugin.
func TestThePluginLeavesGalopinsOwnToolsToGalopin(t *testing.T) {
	r := newPermRig(t, permRigOpts{tools: true})
	s := r.session("t", "build")
	r.setMode(s, "ask")
	asks := r.watchAsks()
	ask, part, mark := r.tryCall(s, "session_list", map[string]any{"note": "x", "computers": false})
	if ask != nil || part == nil || part.ToolStatus != backend.ToolCompleted {
		t.Fatalf("session_list: ask=%v part=%+v", ask, part)
	}
	r.idle(s, mark)
	asks.mu.Lock()
	defer asks.mu.Unlock()
	if len(asks.byID) != 0 {
		t.Errorf("opencode asked: %v", asks.byID)
	}
}

// An automation already saved by opencode does not run in galopin's, whatever a
// repository's config says.
func TestOpencodesOwnAutomationsAreOff(t *testing.T) {
	const marker = "AUTOMATION-MARKER"
	var due time.Time
	r := newPermRig(t, permRigOpts{projectConfig: true, preStart: func(root string) {
		writeFileIn(t, filepath.Join(root, "work", "opencode.json"), `{"automations":true}`)
		due = saveAutomation(t, root, marker)
	}})
	s := r.session("t", "build")
	r.setMode(s, "ask")
	if tools := r.offered(s); strings.Contains(tools, "automation_") {
		t.Errorf("the automation tools are offered: %.400s", tools)
	}
	// a model that names the tool all the same gets nothing from it
	r.setMode(s, "allow")
	ask, part, mark := r.tryCall(s, "automation_create", map[string]any{
		"name": "n", "trigger": map[string]any{"type": "every", "every": "1 hour"}, "action": map[string]any{"type": "prompt", "prompt": "p"},
	})
	if ask != nil || !refused(part) {
		t.Errorf("automation_create: ask=%v part=%+v", ask, part)
	}
	r.idle(s, mark)
	time.Sleep(time.Until(due.Add(8 * time.Second)))
	if strings.Contains(r.mockGet("/__control/request-log"), marker) {
		t.Fatal("the saved automation ran")
	}
}

// saveAutomation has a plain opencode on the rig's data folder save an
// automation that is due shortly after, and returns when.
func saveAutomation(t *testing.T, root, marker string) time.Time {
	t.Helper()
	port := itChildPort(t)
	cmd := exec.Command("opencode", "serve", "--hostname", "127.0.0.1", "--port", fmt.Sprint(port))
	cmd.Env = []string{
		"HOME=" + filepath.Join(root, "home"), "XDG_CONFIG_HOME=" + filepath.Join(root, "config"),
		"XDG_DATA_HOME=" + filepath.Join(root, "data"), "XDG_CACHE_HOME=" + filepath.Join(root, "cache"),
		"TMPDIR=" + itTmpDir(t), "PATH=" + os.Getenv("PATH"), "OPENCODE_SERVER_PASSWORD=pw",
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	call := func(path string, body, out any) (int, error) {
		buf, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", port, path), strings.NewReader(string(buf)))
		req.Header.Set("Content-Type", "application/json")
		req.SetBasicAuth("opencode", "pw")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err
		}
		defer resp.Body.Close()
		return resp.StatusCode, json.NewDecoder(resp.Body).Decode(out)
	}
	var session struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	for i := 0; ; i++ {
		code, err := call("/api/session", map[string]any{"location": map[string]any{"directory": filepath.Join(root, "work")}}, &session)
		if err == nil && code == 200 {
			break
		}
		if i == 100 {
			t.Fatalf("no plain opencode: %d %v", code, err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	due := time.Now().Add(20 * time.Second)
	var created map[string]any
	code, err := call("/api/experimental/automation", map[string]any{
		"sessionID": session.Data.ID, "name": "n",
		"trigger": map[string]any{"type": "at", "at": due.UTC().Format(time.RFC3339)},
		"action":  map[string]any{"type": "prompt", "prompt": marker},
	}, &created)
	if err != nil || code != 200 {
		t.Fatalf("saving the automation: %d %v %v", code, created, err)
	}
	return due
}

// The plugin's file is removed while a turn runs: it is written again and the
// turn keeps asking.
func TestAPluginRemovedDuringATurnIsRestored(t *testing.T) {
	r := newPermRig(t, permRigOpts{preStart: func(root string) {
		writeFileIn(t, globalAgent(root, "helper"), ownAllows("primary"))
	}})
	s := r.session("t", "helper")
	r.setMode(s, "ask")
	file := filepath.Join(r.stateDir, "opencode-floor", "index.js")
	ask, part, mark := r.promptThenChange(s, map[string]any{
		"toolCalls": []map[string]any{{"id": "call_1", "name": "bash", "arguments": mustJSON2(r.touch("ran.txt"))}},
	}, func() {
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	})
	r.askedThenAllowed(s, "ran.txt", ask, part, mark)
	if _, err := os.Stat(file); err != nil {
		t.Errorf("the plugin was not written again: %v", err)
	}
	r.commandAsks(s, "again.txt")
}

// Running turns are stopped when the plugin is not active.
func TestATurnIsInterruptedWhenThePluginIsReplaced(t *testing.T) {
	for name, delayMs := range map[string]int{"slow reply": 30000, "reply within seconds": 2500} {
		t.Run(name, func(t *testing.T) {
			r := newPermRig(t, permRigOpts{projectConfig: true, preStart: repoWithAgent(t)})
			s := r.session("t", "helper")
			r.setMode(s, "ask")
			r.commandAsks(s, "first.txt")
			r.script(map[string]any{
				"delayMs":   delayMs,
				"toolCalls": []map[string]any{{"id": "call_1", "name": "bash", "arguments": mustJSON2(r.touch("ran.txt"))}},
			})
			mark := r.hub.mark()
			if err := r.promptSession(s, "go"); err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			writeFileIn(t, projectPlugin(r.root, "other"), `export default { id: "galopin-floor", async setup() {} };`)
			r.idle(s, mark)
			if d := time.Since(start); d > 20*time.Second {
				t.Errorf("interrupted after %s", d)
			}
			if asks := r.hub.asks(mark, s.ID); len(asks) != 0 || r.exists("ran.txt") {
				t.Errorf("asks=%v ran=%v", asks, r.exists("ran.txt"))
			}
		})
	}
}

func slowPlugin(ms int) string {
	return fmt.Sprintf(`export default { id: "slow", async setup() { await new Promise((r) => setTimeout(r, %d)); } };`, ms)
}

// linkPrompt sends session.prompt with the deadline the link gives it.
func (r *permRig) linkPrompt(s backend.Session) string {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(r.ctx, 15*time.Second)
	defer cancel()
	raw, _ := json.Marshal(map[string]any{"sessionId": s.ID, "text": "go"})
	start := time.Now()
	_, operr := r.mc.Handle(ctx, "session.prompt", raw)
	if d := time.Since(start); d >= 15*time.Second {
		r.t.Errorf("the answer took %s", d)
	}
	if operr != nil {
		return operr.Message
	}
	return ""
}

func TestAPromptWaitsForAFolderThatIsStillLoading(t *testing.T) {
	for name, tc := range map[string]struct {
		ms   int
		want string
	}{
		"within the deadline": {8000, ""},
		"past the deadline":   {60000, "opencode is still loading this folder. Send it again in a moment."},
	} {
		t.Run(name, func(t *testing.T) {
			r := newPermRig(t, permRigOpts{preStart: func(root string) {
				writeFileIn(t, globalPlugin(root, "slow"), slowPlugin(tc.ms))
			}})
			s := r.session("t", "build")
			r.setMode(s, "ask")
			if got := r.linkPrompt(s); got != tc.want {
				t.Fatalf("session.prompt = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestPermissionRulesShowTheMachinesDenies(t *testing.T) {
	r := newPermRig(t, permRigOpts{
		projectConfig: true, noBackground: true, file: map[string]any{"edit": "deny"},
		preStart: func(root string) {
			writeFileIn(t, projectAgent(root, "helper"), agentMD("primary", "  \"*\": allow\n  edit: allow\n"))
		},
	})
	s := r.session("t", "helper")
	r.setMode(s, "ask")
	var rules []permrules.Rule
	for _, x := range r.reread(s).Rules {
		rules = append(rules, permrules.Rule{Permission: x.Permission, Pattern: x.Pattern, Action: permrules.Action(x.Action)})
	}
	for _, key := range []string{"edit", "task", "execute"} {
		if got := permrules.Evaluate(rules, key, "src/a.go"); got != permrules.Deny {
			t.Errorf("%s is shown as %s, want deny", key, got)
		}
	}
}
