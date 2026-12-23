package opencode

// The other half of the floor (floor.go): a plugin galopin writes into its state
// directory and names in OPENCODE_CONFIG_CONTENT.
//
//   - Its permission hook turns every allow into an ask, for every agent and
//     subagent, whenever the agent was added; the machine's denies stay denies.
//     It has the last word over agents' rules and plugins loaded at start.
//   - opencode asks only from tools that ask for themselves, so it asks before
//     every other tool (a plugin's, opencode's session and worktree tools).
//   - It lists tools directly instead of behind Code Mode, which is denied.
//
// An agent's own explicit deny returns before the hook runs, and a hook that
// throws fails the call. Checked against opencode 2.5.1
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
	"galopin/internal/fsutil"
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
)

// The refusals, shown to the user as they are.
const (
	errFloorLoading     = backend.NotSentError("opencode is still loading this folder. Send it again in a moment.")
	errFloorUnconfirmed = backend.NotSentError("galopin could not confirm that this folder's tools ask first, so nothing was sent. Its log on this computer says why.")
)

// selfAskingTools are opencode's tools that ask for themselves, or are
// bookkeeping galopin lets through (question, todowrite, the plan tools). Any
// tool not named here, not galopin's and not an MCP server's is asked for by
// the plugin.
var selfAskingTools = []string{
	"read", "glob", "grep", "edit", "write", "patch", "shell", "webfetch", "websearch",
	"subagent", "skill", "question", "todowrite", "plan_enter", "plan_exit",
	"opencode_list_mcp_resources", "opencode_read_mcp_resource", "opencode_worktree_remove",
}

// floorPluginJS takes, as JSON, the machine's denied actions and the tools it
// does not ask for.
const floorPluginJS = `// Written by galopin at every start; do not edit. Every tool call asks galopin.
const denied = new Set(%s);
const asks = new Set(%s);

// opencode's own groups: an MCP server with such a name is asked for as well.
const builtin = (ns) => /^(opencode|automation|browser)(\.|$)/.test(ns);

export default {
  id: "` + floorPluginID + `",
  async setup(ctx) {
    await ctx.mcp.transform((mcp) => {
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
    await listDirectly();
    await ctx.session.hook("context", async (e) => {
      delete e.tools.execute;
      // A tool registered after ours is still behind it: go last again, for
      // the next request.
      if ((await ctx.tool.list()).some(hidden)) await listDirectly();
    });
    await ctx.permission.hook("evaluate", (e) => {
      if (denied.has(e.action)) e.effect = "deny";
      else if (e.effect !== "deny") e.effect = "ask";
    });
    const fromMCP = async (id) => {
      const ns = (await ctx.tool.list()).find((t) => t.id === id)?.options?.namespace;
      if (!ns || builtin(ns)) return false;
      const servers = await ctx.mcp.list();
      return servers.data.some((s) => s.name.replace(/[^a-zA-Z0-9_-]/g, "_") === ns);
    };
    await ctx.tool.hook("execute.before", async (e) => {
      if (asks.has(e.tool) || (await fromMCP(e.tool))) return;
      // Throws when refused: the tool does not run and the model reads why.
      await ctx.permission.assert({
        sessionID: e.sessionID,
        agent: e.agent,
        action: e.tool,
        resources: ["*"],
        source: { type: "tool", messageID: e.messageID, id: e.id },
      });
    });
  },
};
`

// machineDenies are the permissions (1.x names) this machine refuses whatever
// an agent's rules say: Code Mode (execute), subagents where the machine has
// none, and the owner's own file denies.
func machineDenies(cfg Config, denies map[string]bool) []string {
	out := []string{"execute"}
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
	if cfg.ToolsDir != "" {
		// galopin asks for its own tools itself (tools.go)
		for _, t := range galopinTools {
			asks = append(asks, t.name)
		}
	}
	deniedJSON, _ := json.Marshal(denied)
	asksJSON, _ := json.Marshal(asks)
	path := filepath.Join(dir, "index.js")
	body := []byte(fmt.Sprintf(floorPluginJS, deniedJSON, asksJSON))
	if have, err := os.ReadFile(path); err == nil && bytes.Equal(have, body) {
		return dir, os.Chmod(path, 0o600)
	}
	if err := fsutil.WriteFileAtomic(path, body, 0o600); err != nil {
		return "", fmt.Errorf("writing the permission plugin: %w", err)
	}
	return dir, nil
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
	floorActive  floorState = iota
	floorLoading            // not listed (yet)
	floorWrong              // failed, listed from another path, or unreadable
)

func (b *Backend) floorState(ctx context.Context, dir, want string) (floorState, string) {
	var raw []any
	if err := b.doData(ctx, http.MethodGet, withLoc("/api/plugin", dir), nil, &raw); err != nil {
		return floorWrong, err.Error()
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

// awaitFloor reads dir's plugins until galopin's is active, loading or listed
// wrong for too long. On the first miss the file is written again, which brings
// back a plugin whose file was removed or changed (an unchanged one is left be).
func (b *Backend) awaitFloor(ctx context.Context, dir, want string, loading, wrong time.Duration) (floorState, string) {
	now := time.Now()
	until, wrongUntil := now.Add(loading), time.Time{}
	restored := false
	for {
		state, seen := b.floorState(ctx, dir, want)
		if state == floorActive {
			return state, ""
		}
		if !restored {
			restored = true
			if _, err := writeFloorPlugin(b.cfg); err != nil {
				b.cfg.Logf("opencode: could not restore galopin's permission plugin: %v", err)
			}
		}
		limit := until
		if state == floorWrong {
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
	if b.cfg.Permissions == nil {
		return nil
	}
	want, err := floorPluginDir(b.cfg)
	if err != nil {
		b.cfg.Logf("opencode: %v", err)
		return errFloorUnconfirmed
	}
	dir := ""
	if sessionID != "" {
		dir = b.sessionDir(sessionID)
	}
	if dir == "" {
		dir = workspaceDir
	}
	wait := floorLoadWait
	if d, ok := ctx.Deadline(); ok {
		wait = min(wait, time.Until(d)-floorSendMargin)
	}
	state, seen := b.awaitFloor(ctx, dir, want, wait, floorRestoreWait)
	if state == floorActive {
		return nil
	}
	b.cfg.Logf("opencode: not sending in %s: galopin's permission plugin is not confirmed: %s", dir, seen)
	if state == floorLoading {
		return errFloorLoading
	}
	return errFloorUnconfirmed
}

// CheckSend implements backend.SendChecker: asked before a session is created
// for a prompt, so that a refused one leaves no empty session behind.
func (b *Backend) CheckSend(ctx context.Context, workspaceDir string) error {
	return b.confirmFloor(ctx, workspaceDir, "")
}

// recheckFloor looks again at a folder whose plugins changed, off the event
// path, one check per folder at a time.
func (b *Backend) recheckFloor(dir string) {
	if b.cfg.Permissions == nil || dir == "" {
		return
	}
	b.perm.floorMu.Lock()
	defer b.perm.floorMu.Unlock()
	if _, running := b.perm.rechecks[dir]; running {
		b.perm.rechecks[dir] = true // once more when it is done
		return
	}
	if b.perm.rechecks == nil {
		b.perm.rechecks = map[string]bool{}
	}
	b.perm.rechecks[dir] = false
	go func() {
		for {
			b.checkRunningSessions(dir)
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

// checkRunningSessions interrupts the turns running in dir when galopin's
// plugin is gone there and does not come back.
func (b *Backend) checkRunningSessions(dir string) {
	ctx, cancel := context.WithTimeout(context.Background(), floorRestoreWait+doJSONTimeout)
	defer cancel()
	want, err := floorPluginDir(b.cfg)
	if err != nil || len(b.runningIn(ctx, dir)) == 0 {
		return
	}
	state, seen := b.awaitFloor(ctx, dir, want, floorRestoreWait, floorRestoreWait)
	if state == floorActive {
		return
	}
	for _, id := range b.runningIn(ctx, dir) {
		b.cfg.Logf("opencode: interrupting %s: galopin's permission plugin is no longer active in %s: %s", id, dir, seen)
		if err := b.Cancel(ctx, dir, id); err != nil {
			b.cfg.Logf("opencode: could not interrupt %s: %v", id, err)
		}
	}
}

// runningIn lists the sessions with a turn running in dir.
func (b *Backend) runningIn(ctx context.Context, dir string) []string {
	var active map[string]any
	if err := b.doData(ctx, http.MethodGet, "/api/session/active", nil, &active); err != nil {
		b.cfg.Logf("opencode: could not list the running sessions: %v", err)
		return nil
	}
	var out []string
	for id := range active {
		if sameDir(b.sessionDir(id), dir) {
			out = append(out, id)
		}
	}
	return out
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
