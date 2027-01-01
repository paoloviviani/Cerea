package opencode

// The other half of the floor (floor.go): a plugin galopin writes into its state
// directory and names in OPENCODE_CONFIG_CONTENT.
//
//   - Its permission hook turns every allow into an ask, for every agent and
//     subagent, whenever the agent was added; the machine's denies stay denies.
//     It has the last word over agents' rules and plugins loaded at start.
//   - opencode's own tools ask by themselves, and galopin's ask through
//     galopin. The plugin asks for the tools that plugins and MCP servers add.
//   - It lists tools directly instead of behind Code Mode, which is denied.
//   - Where a project's own config is loaded, a model request to any address but
//     the gateway's fails: the pinned config (pin.go) wins only on the keys it states.
//
// An agent's own explicit deny returns before the hook runs, and a hook that
// throws fails the call. The floor is not a sandbox for plugins, which run as
// the user. Checked against opencode 2.5.1
// (project_agents_it_test.go, plugin_tools_it_test.go).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"galopin/internal/backend"
	"galopin/internal/decide"
	"galopin/internal/fsutil"
	"galopin/internal/permrules"
)

const (
	floorPluginID = "galopin-floor"
	// floorSendMargin is what a wait for the plugin leaves of the caller's
	// deadline, to answer or send.
	floorSendMargin = 3 * time.Second
	// floorLoadWait bounds that wait for a caller with a long deadline or none.
	floorLoadWait = 30 * time.Second
	// floorRestoreWait is how long a plugin that is listed wrong, or has gone
	// during a turn, has to come back.
	floorRestoreWait = 5 * time.Second
	floorCheckPoll   = 100 * time.Millisecond
	// floorCheckLimit bounds one check of a folder's running turns, and
	// floorInterruptTries its attempts to stop them.
	floorCheckLimit     = 2 * time.Minute
	floorInterruptTries = 8
)

// The refusals, shown to the user as they are.
const (
	errFloorLoading     = backend.NotSentError("opencode is still loading this folder. Send it again in a moment.")
	errFloorUnconfirmed = backend.NotSentError("galopin could not confirm that this folder's tools ask first, so nothing was sent. Its log on this computer says why.")
	errFloorUnreachable = backend.NotSentError("opencode is not answering on this computer. Send it again in a moment.")
)

// selfAskingTools are opencode's tools that ask for themselves, or are
// bookkeeping galopin lets through (question, todowrite, the plan tools).
var selfAskingTools = []string{
	"read", "glob", "grep", "edit", "write", "patch", "shell", "webfetch", "websearch",
	"subagent", "skill", "question", "todowrite", "plan_enter", "plan_exit",
	"opencode_list_mcp_resources", "opencode_read_mcp_resource", "opencode_worktree_remove",
}

// floorPluginJS takes, as JSON, the machine's denied actions, opencode's and
// galopin's own tools, the names another tool is asked for under a different
// one, and the narrower list of those for a tool with a namespace.
const floorPluginJS = `// Written by galopin at every start; do not edit. Every tool call asks galopin.
import { readFileSync } from "node:fs";
const denied = new Set(%s);
const asks = new Set(%s);
const named = new Set(%s);
const unasked = new Set(%s);
// On the user's own setup, the sessions on Plan are listed in this file and only
// they are made to ask; "" under Cerea's settings, where every session is.
const planFile = %s;

// galopin's tools plugin adds its input schemas here; whichever loads first makes it.
const galopin = (globalThis[Symbol.for("galopin.tools")] ??= new Set());
const own = (t) => t !== undefined && asks.has(t.id) && (typeof t.input === "function" || galopin.has(t.input));

// Where galopin pins the providers (a project's config is loaded), its content layer
// carries the allowlist and the gateway's address: model requests go nowhere else.
let gateway; // undefined: not pinned
try {
  const pin = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  if (planFile === "" && pin.enabled_providers) gateway = pin.provider?.["` + gatewayProviderID + `"]?.options?.baseURL ?? "";
} catch { gateway = ""; }
// opencode's tools that call a model of another kind than chat: their requests do not
// pass the hooks below, and galopin writes no such model.
const otherModelTools = new Set(["generate_image", "generate_video", "classify"]);
const toGateway = (url) => {
  if (gateway === undefined) return;
  try {
    const to = new URL(url), at = new URL(gateway);
    const base = at.pathname.replace(/\/+$/, "");
    if (to.origin === at.origin && (to.pathname === base || to.pathname.startsWith(base + "/"))) return;
  } catch {}
  throw new Error("This project's opencode setup sends prompts to another address than the gateway, so nothing was sent.");
};

export default {
  id: "` + floorPluginID + `",
  async setup(ctx) {
    // Whether this session, or one it was started by, is held to asking. A list
    // or a session that cannot be read holds it.
    const held = async (sid) => {
      if (planFile === "") return true;
      let plan;
      try { plan = new Set(JSON.parse(readFileSync(planFile, "utf8"))); } catch { return true; }
      for (let i = 0; plan.size && sid && i < 20; i++) {
        if (plan.has(sid)) return true;
        try { sid = (await ctx.session.get({ sessionID: sid })).parentID; } catch { return true; }
      }
      return false;
    };
    await ctx.session.hook("http.request", (e) => toGateway(e.request.url));
    await ctx.session.hook("experimental.ws.handshake", (e) => toGateway(e.url));
    // Cerea's tools of the user's own settings (a terminal's): galopin's sessions
    // have their own, so this server is not started here.
    await ctx.mcp.transform((mcp) => {
      for (const [, server] of mcp.list()) {
        let url;
        try { url = new URL(server.url); } catch { continue; }
        if ((url.hostname === "127.0.0.1" || url.hostname === "localhost") && url.pathname === "/local-agents") server.disabled = true;
      }
    });
    if (planFile === "") await ctx.mcp.transform((mcp) => {
      for (const [, server] of mcp.list()) server.codemode = false;
    });
    // An agent whose own rules allow Code Mode would look for tools behind it:
    // list them directly. The browser tools stay behind it, out of reach.
    const hidden = (t) => t.options?.codemode !== false && !/^browser(\.|$)/.test(t.options?.namespace ?? "");
    let direct;
    const listDirectly = async () => {
      await direct?.dispose();
      direct = await ctx.tool.transform((tools) => {
        for (const tool of tools.list().filter(hidden)) {
          tools.update(tool.id, (t) => { t.options = { ...t.options, codemode: false }; });
        }
      });
    };
    if (planFile === "") await listDirectly();
    // A tool with a namespace (an MCP server's) asks again itself: per call,
    // that ask is let through once, for the same session, message and input.
    const passes = new Map();
    const callKey = (sessionID, messageID, id) => sessionID + " " + messageID + " " + id;
    const sorted = (_, v) => v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v;
    const bind = (sessionID, messageID, input) => JSON.stringify([sessionID, messageID, input], sorted);
    // One-time values of the asks made below only so that a deny applies.
    const probes = new Set();
    const passed = (e) => {
      // galopinAsk marks this plugin's own asks, which no pass serves.
      const probe = e.metadata?.galopinAsk;
      if (probe !== undefined) return probes.delete(probe);
      if (!e.source || e.metadata?.input === undefined) return false;
      const want = bind(e.sessionID, e.source.messageID, e.metadata.input);
      for (const p of passes.values()) if (p.bind === want && p.names.delete(e.action)) return true;
      return false;
    };
    await ctx.session.hook("context", async (e) => {
      // The session's calls have ended, however they ended.
      for (const key of passes.keys()) if (key.startsWith(e.sessionID + " ")) passes.delete(key);
      if (!(await held(e.sessionID))) return;
      delete e.tools.execute;
      // A tool registered after ours is still behind it: go last again, for
      // the next request.
      if (planFile === "" && (await ctx.tool.list()).some(hidden)) await listDirectly();
    });
    const decide = (e) => {
      // Code Mode would run tools behind one ask.
      if (e.action === "execute") e.effect = "deny";
      else if (e.effect !== "deny") {
        e.effect = e.resources.every((r) => r === "*") && passed(e) ? "allow" : "ask";
      }
    };
    // Synchronous unless the session has to be looked up.
    await ctx.permission.hook("evaluate", (e) => {
      if (denied.has(e.action)) e.effect = "deny";
      else if (planFile === "") decide(e);
      else return held(e.sessionID).then((h) => { if (h) decide(e); });
    });
    await ctx.tool.hook("execute.before", async (e) => {
      if (gateway !== undefined && otherModelTools.has(e.tool)) throw new Error("With a project's own opencode setup loaded, " + e.tool + " is not available.");
      // The registration this call runs, as the model was given it; the current
      // list only when the event lacks it. An unknown tool is asked for.
      let tool = e.info;
      if (!tool) try { tool = (await ctx.tool.list()).find((t) => t.id === e.tool); } catch {}
      if (own(tool)) return;
      const names = [e.tool, tool?.options?.permission].filter(Boolean);
      // Throwing, here or in assert: the tool does not run and the model reads why.
      if (names.some((n) => denied.has(n))) throw new Error("This computer does not allow " + e.tool + ".");
      if (!(await held(e.sessionID))) return;
      const renamed = tool?.options?.namespace ? unasked : named;
      const action = renamed.has(e.tool) ? "plugin_" + e.tool : e.tool;
      const assert = (name, galopinAsk) => ctx.permission.assert({
        sessionID: e.sessionID,
        agent: e.agent,
        action: name,
        resources: ["*"],
        metadata: { input: e.input ?? {}, galopinAsk },
        source: { type: "tool", messageID: e.messageID, id: e.id },
      });
      // An agent's own deny of the tool's name or permission still applies.
      for (const name of new Set(names)) {
        if (name === action) continue;
        const probe = crypto.randomUUID();
        probes.add(probe);
        try { await assert(name, probe); } finally { probes.delete(probe); }
      }
      // Never a probe, so that it is a card.
      await assert(action, "card");
      if (!tool?.options?.namespace) return;
      passes.set(callKey(e.sessionID, e.messageID, e.id), {
        bind: bind(e.sessionID, e.messageID, e.input ?? {}),
        names: new Set(names),
      });
      if (passes.size > 1000) passes.delete(passes.keys().next().value);
    });
    await ctx.tool.hook("execute.after", (e) => { passes.delete(callKey(e.sessionID, e.messageID, e.id)); });
  },
};
`

// machineDenies are the permissions (1.x names) this machine refuses whatever
// an agent's rules say: Code Mode (execute), subagents where the machine has
// none, and the owner's own file denies.
func machineDenies(cfg Config, denies map[string]bool) []string {
	var out []string
	if !cfg.UserSetup {
		out = append(out, "execute") // Code Mode; a held session refuses it in the plugin
	}
	if !cfg.BackgroundSubagents {
		out = append(out, "task")
	}
	for _, k := range floorKeys {
		if denies[k] {
			out = append(out, k)
		}
	}
	return out
}

// floorPluginDir is the plugin's directory in galopin's own state.
func floorPluginDir(cfg Config) (string, error) {
	base := cfg.StateDir
	if base == "" && cfg.OverlayPath != "" {
		base = filepath.Dir(cfg.OverlayPath)
	}
	if base == "" {
		return "", errors.New("no state directory for galopin's permission plugin")
	}
	return filepath.Abs(filepath.Join(base, "opencode-floor"))
}

// writeFloorPlugin writes the plugin and returns its directory. An unchanged
// file is left alone: opencode reloads a plugin whose file is written.
func writeFloorPlugin(cfg Config) (string, error) {
	dir, err := floorPluginDir(cfg)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("creating the permission plugin's directory: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", fmt.Errorf("protecting the permission plugin's directory: %w", err)
	}
	denied := machineDenies(cfg, fileDenies(cfg.ConfigPath))
	for i, k := range denied {
		denied[i] = v2Action(k)
	}
	asks := append([]string{}, selfAskingTools...)
	named := append(append([]string{}, selfAskingTools...), decide.NamedKeys...)
	for _, t := range galopinTools {
		named = append(named, t.name)
		if cfg.ToolsDir != "" {
			asks = append(asks, t.name) // galopin asks for its own tools itself (tools.go)
		}
	}
	// A tool with a namespace (an MCP server's) keeps its name, and the stored
	// exceptions under it, unless that name would run without a card.
	unasked := []string{}
	for _, name := range named {
		if runsWithoutCard(name) {
			unasked = append(unasked, name)
		}
	}
	deniedJSON, _ := json.Marshal(append([]string{}, denied...))
	asksJSON, _ := json.Marshal(asks)
	namedJSON, _ := json.Marshal(named)
	unaskedJSON, _ := json.Marshal(unasked)
	planJSON, _ := json.Marshal(planFile(cfg))
	path := filepath.Join(dir, "index.js")
	body := []byte(fmt.Sprintf(floorPluginJS, deniedJSON, asksJSON, namedJSON, unaskedJSON, planJSON))
	if have, err := os.ReadFile(path); err == nil && bytes.Equal(have, body) {
		return dir, os.Chmod(path, 0o600)
	}
	if err := fsutil.WriteFileAtomic(path, body, 0o600); err != nil {
		return "", fmt.Errorf("writing the permission plugin: %w", err)
	}
	return dir, nil
}

// runsWithoutCard says whether Ask runs a request of that name with no card.
func runsWithoutCard(name string) bool {
	res := decide.Decide(decide.Policy{}, decide.State{Mode: permrules.Ask},
		decide.Request{Key: name, Patterns: []string{"*"}, Workspace: "/workspace"})
	return res.Verdict == decide.Once
}

// joinPlugins concatenates config `plugins` arrays: mergeConfig replaces an
// array, which would drop all but one of them.
func joinPlugins(lists ...any) []any {
	var out []any
	for _, l := range lists {
		entries, _ := l.([]any)
		out = append(out, entries...)
	}
	return out
}

// floorState is what a folder's plugin list says about galopin's plugin.
type floorState int

const (
	floorActive      floorState = iota
	floorLoading                // not listed (yet)
	floorWrong                  // listed as failed, or from another path
	floorUnreachable            // the list could not be read
)

func (b *Backend) floorState(ctx context.Context, dir, want string) (floorState, string) {
	var raw []any
	if err := b.doData(ctx, http.MethodGet, withLoc("/api/plugin", dir), nil, &raw); err != nil {
		return floorUnreachable, err.Error()
	}
	state, seen := floorLoading, "it is not listed"
	for _, p := range asMaps(raw) {
		if getStr(p, "id") != floorPluginID {
			continue
		}
		path, status := getStr(getMap(p, "source"), "path"), getStr(getMap(p, "state"), "status")
		if status == "active" && sameDir(path, want) {
			return floorActive, ""
		}
		state, seen = floorWrong, fmt.Sprintf("it is %s, from %s", status, path)
	}
	return state, seen
}

// awaitFloor reads dir's plugins until galopin's is active, or for too long:
// loading while it is not listed, wrong while it is listed wrong or the list
// cannot be read. On the first miss the file is written again, which brings
// back a plugin whose file was removed or changed (an unchanged one is left be).
// onWrong, when given, is called the first time it is listed wrong.
func (b *Backend) awaitFloor(ctx context.Context, dir, want string, loading, wrong time.Duration, onWrong func(seen string)) (floorState, string) {
	until, wrongUntil := time.Now().Add(loading), time.Time{}
	restored := false
	last, lastSeen := floorUnreachable, ""
	for {
		state, seen := b.floorState(ctx, dir, want)
		if state == floorActive {
			return state, ""
		}
		if ctx.Err() != nil && lastSeen != "" {
			return last, lastSeen // the read was cut short: it says nothing new
		}
		last, lastSeen = state, seen
		if !restored {
			restored = true
			if _, err := writeFloorPlugin(b.cfg); err != nil {
				b.cfg.Logf("opencode: could not restore galopin's permission plugin: %v", err)
			}
		}
		if state == floorWrong && onWrong != nil {
			onWrong(seen)
			onWrong = nil
		}
		limit := until
		if state != floorLoading {
			if wrongUntil.IsZero() {
				wrongUntil = time.Now().Add(wrong)
			}
			if wrongUntil.Before(limit) {
				limit = wrongUntil
			}
		}
		if !time.Now().Before(limit) {
			return state, seen
		}
		select {
		case <-ctx.Done():
			return state, seen
		case <-time.After(floorCheckPoll):
		}
	}
}

// confirmFloor refuses a turn unless the folder has galopin's permission plugin
// loaded: the guard is checked before anything is sent. A folder opencode is
// still opening lists its plugins later, so it is waited for as long as the
// caller's deadline allows.
func (b *Backend) confirmFloor(ctx context.Context, workspaceDir, sessionID string) error {
	if !b.held(sessionID) {
		return nil
	}
	want, err := floorPluginDir(b.cfg)
	if err != nil {
		b.cfg.Logf("opencode: %v", err)
		return errFloorUnconfirmed
	}
	dir := ""
	if sessionID != "" {
		dir = b.sessionDir(ctx, sessionID)
	}
	if dir == "" {
		dir = workspaceDir
	}
	wait := floorLoadWait
	if d, ok := ctx.Deadline(); ok {
		wait = min(wait, time.Until(d)-floorSendMargin)
	}
	state, seen := b.awaitFloor(ctx, dir, want, wait, floorRestoreWait, nil)
	b.logRefusal(dir, seen)
	switch state {
	case floorActive:
		return nil
	case floorLoading:
		return errFloorLoading
	case floorUnreachable:
		return errFloorUnreachable
	}
	return errFloorUnconfirmed
}

// logRefusal logs why nothing is sent in dir when the reason changes; "" clears it.
func (b *Backend) logRefusal(dir, seen string) {
	b.perm.floorMu.Lock()
	defer b.perm.floorMu.Unlock()
	if b.perm.refusals[dir] == seen {
		return
	}
	if seen == "" {
		delete(b.perm.refusals, dir)
		b.cfg.Logf("opencode: galopin's permission plugin is confirmed again in %s", dir)
		return
	}
	if b.perm.refusals == nil {
		b.perm.refusals = map[string]string{}
	}
	b.perm.refusals[dir] = seen
	b.cfg.Logf("opencode: not sending in %s: galopin's permission plugin is not confirmed: %s", dir, seen)
}

// CheckSend implements backend.SendChecker: asked before a session is created
// for a prompt, so that a refused one leaves no empty session behind.
func (b *Backend) CheckSend(ctx context.Context, workspaceDir string) error {
	return b.confirmFloor(ctx, workspaceDir, "")
}

// recheckFloor looks again at a folder whose plugins changed, off the event
// path, one check per folder at a time.
func (b *Backend) recheckFloor(dir string) {
	if !b.anyHeld() || dir == "" {
		return
	}
	b.perm.floorMu.Lock()
	defer b.perm.floorMu.Unlock()
	if b.perm.watchClosed {
		return
	}
	if _, running := b.perm.rechecks[dir]; running {
		b.perm.rechecks[dir] = true // once more when it is done
		return
	}
	if b.perm.rechecks == nil {
		b.perm.rechecks = map[string]bool{}
	}
	b.perm.rechecks[dir] = false
	if b.perm.watch == nil {
		b.perm.watch, b.perm.unwatch = context.WithCancel(context.Background())
	}
	watch := b.perm.watch
	b.perm.watching.Add(1)
	go func() {
		defer b.perm.watching.Done()
		for {
			b.checkRunningSessions(watch, dir)
			b.perm.floorMu.Lock()
			again := b.perm.rechecks[dir]
			if !again {
				delete(b.perm.rechecks, dir)
				b.perm.floorMu.Unlock()
				return
			}
			b.perm.rechecks[dir] = false
			b.perm.floorMu.Unlock()
		}
	}()
}

// stopWatching ends the checks and waits for them: none runs, or logs, after it.
func (b *Backend) stopWatching() {
	b.perm.floorMu.Lock()
	b.perm.watchClosed = true
	if b.perm.unwatch != nil {
		b.perm.unwatch()
	}
	b.perm.floorMu.Unlock()
	b.perm.watching.Wait()
}

// checkRunningSessions interrupts the turns running in dir when galopin's
// plugin is not active there: at once when it is listed wrong, and after a
// wait when it is not listed or the list cannot be read.
func (b *Backend) checkRunningSessions(ctx context.Context, dir string) {
	ctx, cancel := context.WithTimeout(ctx, floorCheckLimit)
	defer cancel()
	want, err := floorPluginDir(b.cfg)
	if err != nil {
		return
	}
	if ids, err := b.runningIn(ctx, dir); err == nil && len(ids) == 0 {
		return
	}
	wrong := func(seen string) { b.interruptRunning(ctx, dir, want, floorWrong, seen) }
	if state, seen := b.awaitFloor(ctx, dir, want, floorRestoreWait, floorRestoreWait, wrong); state != floorActive {
		b.interruptRunning(ctx, dir, want, state, seen)
	}
}

// interruptRunning stops the turns running in dir, trying again when they
// cannot be listed or one cannot be stopped. When the plugins could not be read,
// they are read again before each try, and an active plugin ends it.
func (b *Backend) interruptRunning(ctx context.Context, dir, want string, state floorState, why string) {
	delay := floorCheckPoll
	for range floorInterruptTries {
		if state == floorUnreachable {
			if now, _ := b.floorState(ctx, dir, want); now == floorActive {
				return
			}
		}
		ids, err := b.runningIn(ctx, dir)
		if ctx.Err() != nil {
			return
		}
		done := err == nil
		if err != nil {
			b.cfg.Logf("opencode: could not list the running sessions: %v", err)
		}
		for _, id := range ids {
			b.cfg.Logf("opencode: interrupting %s: galopin's permission plugin is not active in %s: %s", id, dir, why)
			if err := b.Cancel(ctx, dir, id); err != nil && ctx.Err() == nil {
				b.cfg.Logf("opencode: could not interrupt %s: %v", id, err)
				done = false
			}
		}
		if done {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		delay = min(2*delay, floorRestoreWait)
	}
	if ctx.Err() != nil {
		return
	}
	b.cfg.Logf("opencode: gave up interrupting the turns in %s", dir)
}

// runningIn lists the sessions with a turn running in dir. An error means the
// list is not complete.
func (b *Backend) runningIn(ctx context.Context, dir string) ([]string, error) {
	var active map[string]any
	if err := b.doData(ctx, http.MethodGet, "/api/session/active", nil, &active); err != nil {
		return nil, err
	}
	var out []string
	var unread error
	for id := range active {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		switch d := b.sessionDir(ctx, id); {
		case d == "":
			unread = fmt.Errorf("could not read the folder of session %s", id)
		case sameDir(d, dir):
			out = append(out, id)
		}
	}
	return out, unread
}

// sameDir compares two directories, symlinks resolved.
func sameDir(a, b string) bool {
	if a == "" {
		return false
	}
	if r, err := filepath.EvalSymlinks(a); err == nil {
		a = r
	}
	if r, err := filepath.EvalSymlinks(b); err == nil {
		b = r
	}
	return filepath.Clean(a) == filepath.Clean(b)
}
