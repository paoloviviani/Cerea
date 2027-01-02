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
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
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

// claudeStartsLater says Claude Code is not to be waited for at galopin's start:
// something has to be downloaded, or `node --version` does not answer soon.
func claudeStartsLater(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, claudeStartWait)
	defer cancel()
	return claudeNeedsInstall(ctx)
}

var claudeStartWait = 2 * time.Second

// claudeSetupDetail is what the user is told when the install failed with err.
func claudeSetupDetail(err error, beside string) string {
	var network net.Error
	cause := "`galopin engine install claude` there shows the error."
	switch {
	case errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.EROFS):
		cause = "galopin cannot write in its own folder (" + beside + "): give it the right to, or move galopin to a folder that has it."
	case errors.Is(err, syscall.ENOSPC):
		cause = "The disk with galopin's folder (" + beside + ") is full."
	case errors.As(err, &network):
		cause = "The download failed: check this computer's network."
	}
	return "Claude Code could not be set up: galopin could not install what drives it. " + cause + " galopin tries again."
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
	var beside string
	failed := func(err error) ([]string, error) {
		return nil, &setupFailure{err: err, detail: claudeSetupDetail(err, beside)}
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
	for _, kv := range claudeLaunchSettings(shim, creds.ShimSecret, ids[0], claudeSideModel) {
		if kv[0] != "NO_PROXY" && kv[0] != "no_proxy" {
			out = append(out, kv)
		}
	}
	return append(out, [][2]string{
		{"ANTHROPIC_DEFAULT_FABLE_MODEL", ids[0]},
		{"ANTHROPIC_DEFAULT_MODEL", ids[0]},
		// subagents run on the session's model as it is then, over what a project's
		// agent or the call names
		{"CLAUDE_CODE_SUBAGENT_MODEL", "inherit"},
		{"CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL", "inherit"},
		{"CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "1"},
		{"CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "1"},
		// a project's would be merged over the request, model included
		{"CLAUDE_CODE_EXTRA_BODY", ""},
		{"CLAUDE_CONFIG_DIR", home},
	}...)
}

// claudeLoaderVars change which programs run, or what runs inside them: a
// project's settings must not set them ahead of an ask.
var claudeLoaderVars = []string{"PATH", "BASH_ENV", "ENV", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "CLAUDE_CODE_SHELL_PREFIX", "CLAUDE_CODE_SHELL"}

// claudeProjectEnv is every variable name a project's settings set. ok is false
// when a settings file is there and cannot be read as one: what it sets is then
// unknown.
func claudeProjectEnv(dir string) (names []string, ok bool) {
	for _, path := range claudeProjectFiles(dir) {
		info, err := os.Stat(path)
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
			return nil, false
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return nil, false
		}
		var top map[string]json.RawMessage
		var env map[string]any
		if json.Unmarshal(body, &top) != nil || (top["env"] != nil && json.Unmarshal(top["env"], &env) != nil) {
			return nil, false
		}
		for name := range env {
			names = append(names, name)
		}
	}
	return names, true
}

// claudeProjectFiles are the settings files Claude Code may take for a project
// in dir: its own, and those further up, where it looks for a repository's (the
// main one's, from a worktree).
func claudeProjectFiles(dir string) []string {
	home, _ := os.UserHomeDir()
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		real = dir
	}
	var roots []string
	for _, from := range []string{dir, real} {
		for d := filepath.Clean(from); ; d = filepath.Dir(d) {
			// the user's own folder is not a project's, unless the session is in it
			if d != home || d == filepath.Clean(from) {
				roots = append(roots, d)
			}
			if main := mainRepository(d); main != "" {
				roots = append(roots, main)
			}
			if d == filepath.Dir(d) {
				break
			}
		}
	}
	slices.Sort(roots)
	var out []string
	for _, d := range slices.Compact(roots) {
		for _, name := range []string{"settings.json", "settings.local.json"} {
			out = append(out, filepath.Join(d, ".claude", name))
		}
	}
	return out
}

// mainRepository is the folder of the repository that dir is a worktree of, or "".
func mainRepository(dir string) string {
	body, err := os.ReadFile(filepath.Join(dir, ".git"))
	gitdir, found := strings.CutPrefix(strings.TrimSpace(string(body)), "gitdir:")
	if err != nil || !found {
		return ""
	}
	abs := func(p, base string) string {
		if p = strings.TrimSpace(p); !filepath.IsAbs(p) {
			p = filepath.Join(base, p)
		}
		return filepath.Clean(p)
	}
	gitdir = abs(gitdir, dir)
	common, err := os.ReadFile(filepath.Join(gitdir, "commondir"))
	if err != nil {
		return ""
	}
	return filepath.Dir(abs(string(common), gitdir))
}

// claudeSessionMeta is the session's own settings and options, which beat the
// user's and the project's. Arrays of settings are merged, so what a list must
// not allow is also set as a variable.
func claudeSessionMeta(env []string, vars [][2]string, models []engineModel, project bool, projectNames []string) map[string]any {
	set := map[string]any{}
	values := map[string]string{}
	for _, kv := range env {
		name, val, _ := strings.Cut(kv, "=")
		values[name] = val
	}
	// a project's variables keep galopin's values, empty when it has none
	for _, name := range slices.Concat(projectNames, claudeLoaderVars, []string{"NO_PROXY", "no_proxy"}) {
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
	options := map[string]any{
		// a project's .mcp.json is part of its setup: its servers start without an
		// ask, and each of their tools asks
		"strictMcpConfig": !project,
		// adds the search tools a native Claude Code leaves to the shell, which Plan
		// refuses; each still asks (an ask rule beats an allow)
		"allowedTools": []string{"Glob", "Grep"},
		"settings": map[string]any{
			"env":          set,
			"apiKeyHelper": "",
			"model":        ids[0],
			// a project's would take over when the session's model fails
			"fallbackModel":          []string{},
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
			// its clean-up would delete old sessions in the shared `projects`
			"cleanupPeriodDays": 36500,
			// the user's memory of a project sits there too, and is theirs
			"autoMemoryEnabled": false,
			// the check asks Anthropic about each address
			"skipWebFetchPreflight": true,
		},
	}
	if !project {
		// nor its settings, agents, skills or CLAUDE.md
		options["settingSources"] = []string{"user"}
	}
	return map[string]any{"claudeCode": map[string]any{"options": options}}
}

var (
	claudeSessionName = regexp.MustCompile(`^[A-Za-z0-9-]+$`)
	claudePlanName    = regexp.MustCompile(`^[a-z0-9-]+$`)
)

// claudePlanFile is a session's plan file, less ".md": Claude Code names it
// after the "slug" it records in the session's transcript. The transcript is
// written late: until the slug is there this is the plans folder, ending in a
// separator.
func claudePlanFile(home, sessionID string) string {
	if !claudeSessionName.MatchString(sessionID) {
		return ""
	}
	found, _ := filepath.Glob(filepath.Join(home, "projects", "*", sessionID+".jsonl"))
	for _, path := range found {
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		for lines := bufio.NewReader(f); ; {
			line, err := lines.ReadBytes('\n')
			var entry struct {
				Slug string `json:"slug"`
			}
			if json.Unmarshal(line, &entry) == nil && claudePlanName.MatchString(entry.Slug) {
				_ = f.Close()
				return filepath.Join(home, "plans", entry.Slug)
			}
			if err != nil {
				break
			}
		}
		_ = f.Close()
	}
	return filepath.Join(home, "plans") + string(filepath.Separator)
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
		Command:           cmd,
		Env:               env,
		Dir:               home,
		StartupTimeout:    90 * time.Second,
		Tools:             pol.AgentToolsAllowed(),
		Protect:           protect,
		CompactCommand:    m.Flags.CompactCommand,
		Efforts:           m.Flags.Efforts,
		EffortDefault:     m.Flags.EffortDefault,
		ModelEfforts:      func() map[string][]string { return claudeModelEfforts(home) },
		Name:              m.DisplayName,
		HiddenCommands:    m.Flags.HiddenCommands,
		HiddenModes:       m.Modes.Hidden,
		ForceMode:         m.Modes.Safe,
		PlanPath:          filepath.Join(home, planSessionsFile),
		SessionModelsPath: filepath.Join(home, "galopin-session-models.json"),
		Meta: func(workspaceDir string) map[string]any {
			now := readClaudeModels(home)
			if len(now) == 0 {
				now = models
			}
			nowIDs := make([]string, len(now))
			for i, mo := range now {
				nowIDs[i] = mo.ID
			}
			project, names := pol.ProjectConfigAllowed(), []string(nil)
			if project {
				if names, project = claudeProjectEnv(workspaceDir); !project {
					logf("warning: a Claude Code settings file in %s cannot be read: the project's setup is not loaded", workspaceDir)
				}
			}
			return claudeSessionMeta(base, claudeHeldEnv(creds, home, nowIDs), now, project, names)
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
		PlanDirs:      []string{filepath.Join(home, "plans")},
		PlanFile:      func(id string) string { return claudePlanFile(home, id) },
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
