package main

// Finding the coding agents installed on this computer (ADR 0180). Looking is
// only LookPath and stat; asking a user's own install for its version is the one
// process, run when that agent is about to be started.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"galopin/packaging"
)

// agentOrder is the order an agent is preferred in when nothing names a default.
var agentOrder = []string{engineOpencode, engineVibe, engineGoose, engineClaude}

// agentCommands is the program a user's own install of each agent puts on PATH.
var agentCommands = map[string]string{engineOpencode: "opencode", engineVibe: "vibe-acp", engineGoose: "goose", engineClaude: "claude"}

// agentName is how an agent is named to the user.
func agentName(engine string) string {
	if m := manifestEngine(engine); m != nil {
		return m.DisplayName
	}
	return engine
}

func testedVersion(engine string) string {
	switch engine {
	case engineOpencode:
		return packaging.OpencodeVersion()
	case engineClaude:
		// the user's own program; the pin in its manifest is the adapter's
		return packaging.ClaudeCodeVersion()
	}
	return enginePins[manifestEngine(engine).Pin]()
}

// userBinDirs are the folders installers use that a service's PATH lacks.
var userBinDirs = func() []string {
	var dirs []string
	if home, err := os.UserHomeDir(); err == nil {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"), filepath.Join(home, ".opencode", "bin"))
	}
	return append(dirs, "/opt/homebrew/bin", "/usr/local/bin")
}

// userInstall is the user's own copy of an agent: the first program of its name,
// on PATH and then in userBinDirs, that is that agent; "" when none is.
func userInstall(engine string) string {
	name := agentCommands[engine]
	var candidates []string
	if p, err := exec.LookPath(name); err == nil {
		candidates = append(candidates, p)
	}
	dirs := userBinDirs()
	if home, err := os.UserHomeDir(); err == nil && engine == engineClaude {
		dirs = append(dirs, filepath.Join(home, ".claude", "local"))
	}
	for _, d := range dirs {
		p := filepath.Join(d, name)
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			candidates = append(candidates, p)
		}
	}
	for _, p := range candidates {
		// a shim 'galopin setup claude' wrote would start galopin again
		if !isSetupShim(p) && isAgent(engine, p) {
			return p
		}
	}
	return ""
}

// identity is what each agent prints that another program of the same name does
// not (pressly/goose, a database tool, is also "goose").
var identity = map[string]struct {
	args []string
	says string
}{
	engineOpencode: {[]string{"--help"}, "opencode"},
	engineVibe:     {[]string{"--help"}, "mistral vibe"},
	engineGoose:    {[]string{"acp", "--help"}, "acp agent"},
	engineClaude:   {[]string{"--version"}, "claude code"},
}

type probed struct {
	size     int64
	modified time.Time
	ok       bool
	at       time.Time
}

// A "no" is asked again after probeRetry: a program that hung or failed once may
// answer later. Variables for tests.
var (
	probeTimeout = time.Minute // generous: a first run of a new binary is scanned by macOS
	probeRetry   = 10 * time.Minute
)

var (
	probesMu sync.Mutex
	probes   = map[string]probed{}
)

// isAgent asks a program whether it is the agent, once for each version of the
// file (a "no" again after probeRetry). It is run with homes of its own to write
// in, not the user's.
func isAgent(engine, path string) bool {
	fi, err := os.Stat(path)
	if err != nil {
		return false
	}
	key := engine + " " + path
	probesMu.Lock()
	p, known := probes[key]
	probesMu.Unlock()
	if known && p.size == fi.Size() && p.modified.Equal(fi.ModTime()) && (p.ok || time.Since(p.at) < probeRetry) {
		return p.ok
	}
	tmp, err := os.MkdirTemp("", "galopin-probe-")
	if err != nil {
		return false
	}
	defer os.RemoveAll(tmp)
	// Not under the lock: one that hangs holds up nobody else.
	ctx, cancel := context.WithTimeout(context.Background(), probeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, identity[engine].args...)
	cmd.Env = append(os.Environ(), "VIBE_HOME="+tmp, "GOOSE_PATH_ROOT="+tmp, "CLAUDE_CONFIG_DIR="+tmp)
	cmd.WaitDelay = 5 * time.Second
	killGroupOnCancel(cmd)
	out, err := cmd.CombinedOutput()
	var exited *exec.ExitError
	if ctx.Err() == nil && err != nil && !errors.As(err, &exited) {
		return false // it did not run: asked again next time
	}
	ok := ctx.Err() == nil && err == nil && strings.Contains(strings.ToLower(packaging.Plain(out)), identity[engine].says)
	probesMu.Lock()
	defer probesMu.Unlock()
	probes[key] = probed{fi.Size(), fi.ModTime(), ok, time.Now()}
	return ok
}

// agentFound is an installed agent: what to run, and whether it is the user's own
// copy (never updated or written to, and held to the tested version).
type agentFound struct {
	engine string
	cmd    []string
	own    bool
	// userSetup runs it on the user's own setup (ADR 0180), not Cerea's.
	userSetup bool
}

// findAgent looks for an engine: its override variable, then galopin's pinned
// copy, then the user's own install. opencode has no override and no pinned
// folder: what the install line puts in ~/.opencode/bin is found as any other.
func findAgent(engine string) (agentFound, bool) {
	m := manifestEngine(engine)
	// Claude Code is always the user's own; galopin installs only what drives it.
	if m != nil && engine != engineClaude {
		if cmd, err := m.command(); err == nil {
			return agentFound{engine: engine, cmd: cmd}, true
		}
		// An engine galopin refuses (a rejected manifest) is not looked for.
		if engineRefusal(engine) != nil {
			return agentFound{}, false
		}
	}
	return ownAgent(engine)
}

// ownAgent is the user's own install of an engine, ready to run.
func ownAgent(engine string) (agentFound, bool) {
	m := manifestEngine(engine)
	if m != nil && engineRefusal(engine) != nil {
		return agentFound{}, false
	}
	p := userInstall(engine)
	if p == "" {
		return agentFound{}, false
	}
	cmd := []string{p}
	if m != nil {
		args := m.Binary.Args
		if m.Binary.OverrideArgs != nil {
			args = *m.Binary.OverrideArgs
		}
		cmd = append(cmd, args...)
	}
	return agentFound{engine: engine, cmd: cmd, own: true}, true
}

// engineAuto is `enroll --engine auto`: pair with what is installed.
const engineAuto = "auto"

// installedEngine is the first agent installed here, else opencode. In a
// container 'run' looks for nothing, so the user's own goose or Vibe would not
// be run there and does not count.
func installedEngine() string {
	for _, engine := range agentOrder {
		if engine == engineClaude {
			continue // never a pairing's engine
		}
		f, ok := findAgent(engine)
		if ok && !(f.own && engine != engineOpencode && inContainerForAgents()) {
			return engine
		}
	}
	return engineOpencode
}

// engineNote says which copy of the paired engine will run: the user's own
// install, or what galopin's installer put here.
func engineNote(engine, pinned string, installed func() string) string {
	if f, ok := findAgent(engine); ok && f.own {
		return fmt.Sprintf("engine: %s, your own install at %s (galopin never changes it; it is tested with %s).", agentName(engine), f.cmd[0], pinned)
	}
	return fmt.Sprintf("engine: %s %s. %s", agentName(engine), pinned, installed())
}

// vibeBin is the Vibe program this computer runs: galopin's own, else the user's.
func vibeBin() string {
	if cmd, err := vibeCommand(); err == nil {
		return cmd[0]
	}
	return userInstall(engineVibe)
}

func parseVersion(s string) (v [3]int, ok bool) {
	parts := strings.SplitN(strings.TrimPrefix(s, "v"), ".", 3)
	if len(parts) < 2 {
		return v, false
	}
	for i, p := range parts {
		p, _, _ = strings.Cut(p, "-")
		p, _, _ = strings.Cut(p, "+")
		n, err := strconv.Atoi(p)
		if err != nil {
			return v, false
		}
		v[i] = n
	}
	return v, true
}

// judgeVersion decides whether a user's own install may run beside the release
// galopin is tested with: not one older than its major.minor, or one that does
// not say which it is. detail is for the user, "" when there is nothing to say.
func judgeVersion(engine, have, tested string) (ok bool, detail string) {
	name := agentName(engine)
	if engine == engineClaude {
		return judgeClaudeVersion(have, tested)
	}
	t, _ := parseVersion(tested)
	needed := fmt.Sprintf("version %d.%d or later is needed", t[0], t[1])
	h, parsed := parseVersion(have)
	switch {
	case !parsed:
		return false, fmt.Sprintf("%s did not say which version it is, and %s.", name, needed)
	case h[0] < t[0] || h[0] == t[0] && h[1] < t[1]:
		return false, fmt.Sprintf("%s %s is installed, and %s.", name, strings.TrimPrefix(have, "v"), needed)
	case h[0] > t[0] || h[0] == t[0] && (h[1] > t[1] || h[2] > t[2]):
		return true, fmt.Sprintf("%s %s is newer than the version galopin is tested with (%s).", name, strings.TrimPrefix(have, "v"), tested)
	}
	return true, ""
}

// judgeClaudeVersion: the adapter names the oldest Claude Code it drives, to the
// patch, and releases come too often to hold one to major.minor.
func judgeClaudeVersion(have, tested string) (ok bool, detail string) {
	name := agentName(engineClaude)
	least, _ := parseVersion(claudeCodeMinimum)
	t, _ := parseVersion(tested)
	h, parsed := parseVersion(have)
	switch {
	case !parsed:
		return false, fmt.Sprintf("%s did not say which version it is, and version %s or later is needed.", name, claudeCodeMinimum)
	case slices.Compare(h[:], least[:]) < 0:
		return false, fmt.Sprintf("%s %s is installed, and version %s or later is needed.", name, have, claudeCodeMinimum)
	case slices.Compare(h[:], t[:]) > 0:
		return true, fmt.Sprintf("%s %s is newer than the version galopin is tested with (%s).", name, have, tested)
	}
	return true, ""
}

// usedTooOld is the detail for a paired agent older than judgeVersion accepts,
// which is used all the same: worded so that it does not read as unusable.
func usedTooOld(engine, have, tested string) string {
	if have == "" {
		return agentName(engine) + " did not say which version it is. It is used, but update it."
	}
	return fmt.Sprintf("%s %s is older than galopin was tested with (%s). It is used, but update it.", agentName(engine), have, tested)
}

// ownVersion asks a user's own install for its version, in the environment
// galopin runs that agent in, so it reads galopin's home and not the user's.
func ownVersion(ctx context.Context, f agentFound, credsPath string) string {
	// generous: a first run of a new binary is scanned by macOS
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, f.cmd[0], "--version")
	if m := manifestEngine(f.engine); m != nil {
		cmd.Env = m.environ(m.homeFor(credsPath), os.Environ())
	}
	cmd.WaitDelay = 5 * time.Second
	out, err := cmd.Output()
	w := strings.Fields(packaging.Plain(out))
	if err != nil || len(w) == 0 {
		return ""
	}
	if f.engine == engineClaude {
		return w[0] // "2.1.358 (Claude Code)"
	}
	return w[len(w)-1]
}
