package main

// Claude Code (ADR 0180). galopin drives the Claude Code the user installed and
// signed in to, through the claude-agent-acp adapter. galopin never installs or
// updates Claude Code and offers no sign-in.
//
// On Cerea's settings it has a config folder of galopin's own and runs on the
// gateway's models: none of the user's settings, sign-in or keys are read. What
// a project's settings could otherwise change is set in the session's own
// settings, which beat them (claudeSessionMeta). On the user's own setup it
// runs as it would in a terminal.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	"galopin/internal/policy"
	"galopin/packaging"
)

const (
	engineClaude = "claude"
	// claudeCodeMinimum is the adapter's minimumClaudeCodeVersion.
	claudeCodeMinimum = "2.1.327"
	// claudeModelsFile is the gateway's models as Claude Code is told of them.
	claudeModelsFile = "models.json"
)

func claudeHomeFor(credsPath string) string { return manifestEngine(engineClaude).homeFor(credsPath) }

// setupFailure is an agent that could not be set up, with a sentence for the user.
type setupFailure struct {
	detail string
	err    error
}

func (e *setupFailure) Error() string { return e.err.Error() }
func (e *setupFailure) Unwrap() error { return e.err }

// claudeInstaller is replaced by tests.
var claudeInstaller = newEngineInstaller

// claudeInstallPaths is the folder the adapter is installed in and galopin's own.
func claudeInstallPaths() (dir, beside string, err error) {
	exe, err := os.Executable()
	if err != nil {
		return "", "", fmt.Errorf("finding galopin's own directory: %w", err)
	}
	beside = filepath.Dir(exe)
	return filepath.Join(beside, claudeInstallDirName), beside, nil
}

// claudeNeedsInstall says starting Claude Code would first download something.
func claudeNeedsInstall(ctx context.Context) bool {
	if os.Getenv(manifestEngine(engineClaude).Binary.OverrideEnv) != "" {
		return false
	}
	dir, _, err := claudeInstallPaths()
	return err == nil && (!claudeAdapterCurrent(dir, packaging.ClaudeAdapterLock()) || claudeNode(ctx, dir, systemNode) == "")
}

type logWriter struct{}

func (logWriter) Write(p []byte) (int, error) {
	logf("%s", strings.TrimRight(string(p), "\n"))
	return len(p), nil
}

// claudeAdapter is the command that runs the adapter, installing it first when
// it is not there.
func claudeAdapter(ctx context.Context) ([]string, error) {
	m := manifestEngine(engineClaude)
	failed := func(err error) ([]string, error) {
		return nil, &setupFailure{err: err, detail: "Claude Code could not be set up: galopin could not install what drives it. " +
			"Check this computer's network; `galopin engine install claude` there shows the error. galopin tries again."}
	}
	if entry := os.Getenv(m.Binary.OverrideEnv); entry != "" {
		logf("%s", m.overrideWarning())
		node := systemNode(ctx)
		if node == "" {
			return failed(fmt.Errorf("no Node %d or later for %s", claudeNodeMajor, m.Binary.OverrideEnv))
		}
		return []string{node, entry}, nil
	}
	dir, beside, err := claudeInstallPaths()
	if err != nil {
		return failed(err)
	}
	if claudeNeedsInstall(ctx) {
		if err := claudeInstaller(beside, logWriter{}).install(ctx, engineClaude); err != nil {
			return failed(err)
		}
	}
	node := claudeNode(ctx, dir, systemNode)
	if node == "" {
		return failed(errors.New("no Node to run the adapter with"))
	}
	return []string{node, filepath.Join(dir, filepath.FromSlash(m.Binary.Path))}, nil
}

// --- models -------------------------------------------------------------------

// claudeEfforts are the levels the adapter's effort option takes.
var claudeEfforts = []string{"low", "medium", "high", "xhigh", "max"}

func writeClaudeModels(home string, models []gatewayModel) error {
	list := manifestEngine(engineClaude).engineModels(models)
	if len(list) == 0 {
		return errNoModels
	}
	body, err := json.Marshal(list)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(home, claudeModelsFile), body, 0o600)
}

func readClaudeModels(home string) []engineModel {
	body, err := os.ReadFile(filepath.Join(home, claudeModelsFile))
	if err != nil {
		return nil
	}
	var out []engineModel
	if json.Unmarshal(body, &out) != nil {
		return nil
	}
	return out
}

func claudeBackendModels(home string) []backend.Model {
	var out []backend.Model
	for _, m := range readClaudeModels(home) {
		label := m.Display
		if label == "" {
			label = m.ID
		}
		out = append(out, backend.Model{ID: m.ID, Label: label, ProviderID: policy.GatewayProviderID, Images: m.Images})
	}
	return out
}

func claudeModelEfforts(home string) map[string][]string {
	out := map[string][]string{}
	for _, m := range readClaudeModels(home) {
		for _, e := range m.Efforts {
			if slices.Contains(claudeEfforts, e) {
				out[m.ID] = append(out[m.ID], e)
			}
		}
	}
	return out
}

// writeModels brings the models file up to date; one written before stays when
// they cannot be listed, unless the user asked.
func (s *agentStarter) writeClaudeModels(ctx context.Context, asked bool) error {
	home := claudeHomeFor(s.credsPath)
	have := len(readClaudeModels(home)) > 0
	if s.opts.noRefreshModels || s.opts.noShim {
		if have {
			return nil
		}
	}
	creds := s.creds
	models, err := discoverModels(ctx, &creds, s.sh.Token)
	if err != nil {
		if have && !asked {
			logf("warning: model refresh skipped: %v", err)
			return nil
		}
		return fmt.Errorf("%w: %v", errNoModels, err)
	}
	return writeClaudeModels(home, models)
}

// --- Cerea's settings ---------------------------------------------------------

// claudeHeldEnv is what Claude Code is held to on Cerea's settings, as variables:
// set on the process, and again in the session's settings, where a project's own
// "env" would otherwise win.
func claudeHeldEnv(creds *credentials, home string, ids []string) [][2]string {
	shim := fmt.Sprintf("127.0.0.1:%d", creds.ShimPort)
	var out [][2]string
	for _, kv := range claudeLaunchSettings(shim, creds.ShimSecret, ids[0], ids[0]) {
		if kv[0] != "NO_PROXY" && kv[0] != "no_proxy" {
			out = append(out, kv)
		}
	}
	return append(out, [][2]string{
		{"ANTHROPIC_DEFAULT_FABLE_MODEL", ids[0]},
		{"ANTHROPIC_DEFAULT_MODEL", ids[0]},
		{"CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL", ids[0]},
		// over what a project's agent names for itself
		{"CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "1"},
		{"CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "1"},
		// a project's would be merged over the request, model included
		{"CLAUDE_CODE_EXTRA_BODY", ""},
		{"CLAUDE_CONFIG_DIR", home},
	}...)
}

// claudeLoaderVars change which programs run, or what runs inside them: a
// project's settings must not set them ahead of an ask.
var claudeLoaderVars = []string{"PATH", "BASH_ENV", "ENV", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS"}

// claudeSessionMeta is the session's own settings and options, which beat the
// user's and the project's. Arrays of settings are merged, so what a list must
// not allow is also set as a variable.
func claudeSessionMeta(env []string, vars [][2]string, models []engineModel, projectServers bool) map[string]any {
	set := map[string]any{}
	values := map[string]string{}
	for _, kv := range env {
		name, val, _ := strings.Cut(kv, "=")
		values[name] = val
	}
	for _, name := range append(slices.Clone(claudeLoaderVars), "NO_PROXY", "no_proxy") {
		set[name] = values[name]
	}
	for _, kv := range vars {
		set[kv[0]] = kv[1]
	}
	var (
		ids       []string
		picker    []any
		overrides = map[string]any{}
	)
	for _, m := range models {
		label := m.Display
		if label == "" {
			label = m.ID
		}
		ids = append(ids, m.ID)
		picker = append(picker, map[string]any{"model": m.ID, "label": label})
		// a project's modelOverrides would rename the model on the wire
		overrides[m.ID] = m.ID
	}
	return map[string]any{"claudeCode": map[string]any{"options": map[string]any{
		// a project's .mcp.json is part of its setup: its servers start without an
		// ask, and each of their tools asks
		"strictMcpConfig": !projectServers,
		"settings": map[string]any{
			"env":                    set,
			"apiKeyHelper":           "",
			"model":                  ids[0],
			"availableModels":        ids,
			"enforceAvailableModels": true,
			"modelOverrides":         overrides,
			"modelPicker":            map[string]any{"options": picker, "replaceBuiltInOptions": true},
			// every tool asks, so that galopin decides
			"permissions": map[string]any{"ask": []string{"*"}},
			// a hook can allow a call, which then runs whatever galopin answers
			"disableAllHooks": true,
			// a sandbox can be set to run commands without asking
			"sandbox": map[string]any{"enabled": false, "autoAllowBashIfSandboxed": false},
		},
	}}}
}

// claudeConfig is the ACP backend's Config on Cerea's settings. bin is the
// user's Claude Code.
func claudeConfig(m *engineManifest, cmd []string, bin string, creds *credentials, credsPath string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) (backendacp.Config, error) {
	if creds.ShimPort == 0 || creds.ShimSecret == "" {
		return backendacp.Config{}, fmt.Errorf("the credential file records no proxy port or secret: re-run 'galopin enroll'")
	}
	home := m.homeFor(credsPath)
	if err := os.MkdirAll(home, 0o700); err != nil {
		return backendacp.Config{}, err
	}
	if err := os.Chmod(home, 0o700); err != nil {
		return backendacp.Config{}, err
	}
	models := readClaudeModels(home)
	if len(models) == 0 {
		return backendacp.Config{}, errNoModels
	}
	if err := linkClaudeProjects(home); err != nil {
		return backendacp.Config{}, fmt.Errorf("sharing Claude Code's sessions: %w", err)
	}
	ids := make([]string, len(models))
	for i, mo := range models {
		ids[i] = mo.ID
	}
	env := m.environ(home, os.Environ())
	for _, kv := range claudeHeldEnv(creds, home, ids) {
		env = append(env, kv[0]+"="+kv[1])
	}
	env = append(env, "CLAUDE_CODE_EXECUTABLE="+bin)
	base := slices.Clone(env)
	return backendacp.Config{
		Command:        cmd,
		Env:            env,
		Dir:            home,
		StartupTimeout: 90 * time.Second,
		Tools:          pol.AgentToolsAllowed(),
		Protect:        protect,
		CompactCommand: m.Flags.CompactCommand,
		Efforts:        m.Flags.Efforts,
		EffortDefault:  m.Flags.EffortDefault,
		ModelEfforts:   func() map[string][]string { return claudeModelEfforts(home) },
		Name:           m.DisplayName,
		HiddenCommands: m.Flags.HiddenCommands,
		HiddenModes:    m.Modes.Hidden,
		ForceMode:      m.Modes.Safe,
		PlanPath:       filepath.Join(home, planSessionsFile),
		Meta: func() map[string]any {
			now := readClaudeModels(home)
			if len(now) == 0 {
				now = models
			}
			nowIDs := make([]string, len(now))
			for i, mo := range now {
				nowIDs[i] = mo.ID
			}
			return claudeSessionMeta(base, claudeHeldEnv(creds, home, nowIDs), now, pol.ProjectConfigAllowed())
		},
		Models: func() []backend.Model { return claudeBackendModels(home) },
		ModelProvider: func(id string) string {
			if slices.ContainsFunc(readClaudeModels(home), func(mo engineModel) bool { return mo.ID == id }) {
				return policy.GatewayProviderID
			}
			return ""
		},
		ModelsCurrent: true,
		ListedOnly:    true,
		OnceOnly:      true,
		AllowTools:    map[string]bool{"ToolSearch": true},
		HoldPlan:      true,
		Elsewhere:     claudeOpenElsewhere,
		Logf:          func(format string, args ...any) { logf(format, args...) },
	}, nil
}

// claudeUserConfig is the ACP backend's Config on the user's own setup: their
// Claude Code as in a terminal. Nothing of theirs is written by galopin.
func claudeUserConfig(m *engineManifest, cmd []string, bin, credsPath string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) (backendacp.Config, error) {
	home := m.homeFor(credsPath)
	if err := os.MkdirAll(home, 0o700); err != nil {
		return backendacp.Config{}, err
	}
	userHome, err := os.UserHomeDir()
	if err != nil {
		return backendacp.Config{}, err
	}
	cfg := m.userConfig(cmd, pol, protect, logf)
	cfg.Env = append(os.Environ(), "CLAUDE_CODE_EXECUTABLE="+bin)
	cfg.Dir = userHome
	cfg.EffortDefault = m.Flags.EffortDefault
	cfg.PlanPath = filepath.Join(home, planSessionsFile)
	cfg.Elsewhere = claudeOpenElsewhere
	cfg.ErrorHint = claudeErrorHint
	return cfg, nil
}

func claudeErrorHint(message string) string {
	if strings.Contains(message, "Authentication required") {
		return "Claude Code is not signed in on this computer. Users sign in by running `claude` there."
	}
	return ""
}

// startClaude starts Claude Code; f.cmd is the user's own program.
func (s *agentStarter) startClaude(ctx context.Context, f agentFound, protect func(string, string) bool) (runningBackend, error) {
	m := manifestEngine(engineClaude)
	// absolute: the agent starts in another folder than galopin
	credsPath, err := filepath.Abs(s.credsPath)
	if err != nil {
		return nil, err
	}
	bin, err := filepath.Abs(f.cmd[0])
	if err != nil {
		return nil, err
	}
	if !f.userSetup {
		if err := s.writeClaudeModels(ctx, false); err != nil {
			return nil, err
		}
	}
	cmd, err := claudeAdapter(ctx)
	if err != nil {
		return nil, err
	}
	var cfg backendacp.Config
	if f.userSetup {
		cfg, err = claudeUserConfig(m, cmd, bin, credsPath, s.pol, protect, logf)
	} else {
		creds := s.creds
		cfg, err = claudeConfig(m, cmd, bin, &creds, credsPath, s.pol, protect, logf)
	}
	if err != nil {
		return nil, err
	}
	back := backendacp.New(cfg)
	if err := back.Start(ctx); err != nil {
		_ = back.Stop()
		return nil, fmt.Errorf("starting %s: %w", m.DisplayName, err)
	}
	return back, nil
}

// --- the user's own folder ----------------------------------------------------

// userClaudeDir is the config folder the user's own Claude Code keeps.
func userClaudeDir() (string, error) {
	if d := os.Getenv("CLAUDE_CONFIG_DIR"); d != "" {
		return filepath.Abs(d)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".claude"), nil
}

// linkClaudeProjects points home's projects folder, where the transcripts are,
// at the user's, so that a folder's sessions are the same here and in a
// terminal. Nothing else of theirs is shared.
func linkClaudeProjects(home string) error {
	user, err := userClaudeDir()
	if err != nil {
		return err
	}
	if user == filepath.Clean(home) {
		return nil
	}
	target := filepath.Join(user, "projects")
	if err := os.MkdirAll(target, 0o700); err != nil {
		return err
	}
	link := filepath.Join(home, "projects")
	if cur, err := os.Readlink(link); err == nil {
		if cur == target {
			return nil
		}
		if err := os.Remove(link); err != nil {
			return err
		}
	} else if _, statErr := os.Lstat(link); statErr == nil {
		if err := os.Rename(link, link+".isolated-"+time.Now().Format("20060102-150405")); err != nil {
			return err
		}
	} else if !errors.Is(statErr, fs.ErrNotExist) {
		return statErr
	}
	return os.Symlink(target, link)
}

// claudeOpenElsewhere says a Claude Code that is not galopin's holds the session.
// Claude Code takes no lock; each running one records itself in
// sessions/<pid>.json. Only those files are read, never the keys beside them.
func claudeOpenElsewhere(sessionID string) bool {
	dir, err := userClaudeDir()
	if err != nil {
		return false
	}
	entries, err := os.ReadDir(filepath.Join(dir, "sessions"))
	if err != nil {
		return false
	}
	for _, e := range entries {
		pid, err := strconv.Atoi(strings.TrimSuffix(e.Name(), ".json"))
		if err != nil || !strings.HasSuffix(e.Name(), ".json") || pid <= 0 {
			continue
		}
		body, err := os.ReadFile(filepath.Join(dir, "sessions", e.Name()))
		if err != nil {
			continue
		}
		var s struct {
			PID       int    `json:"pid"`
			SessionID string `json:"sessionId"`
			ProcStart string `json:"procStart"`
		}
		if json.Unmarshal(body, &s) != nil || s.SessionID != sessionID || s.PID != pid {
			continue
		}
		if processAlive(pid, s.ProcStart) && !startedByUs(pid) {
			return true
		}
	}
	return false
}

// procStat is the parent and start time of a process where /proc says them.
func procStat(pid int) (ppid int, start string, ok bool) {
	body, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, "", false
	}
	// the name, in parentheses, may hold spaces
	_, rest, found := strings.Cut(string(body), ") ")
	if i := strings.LastIndex(string(body), ") "); found && i >= 0 {
		rest = string(body)[i+2:]
	}
	f := strings.Fields(rest)
	if len(f) < 20 {
		return 0, "", false
	}
	ppid, err = strconv.Atoi(f[1])
	return ppid, f[19], err == nil
}

// processAlive says pid runs, and is the process that wrote start.
func processAlive(pid int, start string) bool {
	if _, got, ok := procStat(pid); ok {
		return start == "" || got == start
	}
	p, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	err = p.Signal(syscall.Signal(0))
	return err == nil || errors.Is(err, syscall.EPERM)
}

// startedByUs says pid descends from this galopin: its own adapter's.
func startedByUs(pid int) bool {
	self := os.Getpid()
	for i := 0; i < 32 && pid > 1; i++ {
		if pid == self {
			return true
		}
		ppid, _, ok := procStat(pid)
		if !ok {
			out, err := exec.Command("ps", "-o", "ppid=", "-p", strconv.Itoa(pid)).Output()
			if err != nil {
				return false
			}
			if ppid, err = strconv.Atoi(strings.TrimSpace(string(out))); err != nil {
				return false
			}
		}
		pid = ppid
	}
	return false
}
