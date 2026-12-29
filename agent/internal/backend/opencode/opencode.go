// Package opencode implements internal/backend.Backend over `opencode
// serve`'s HTTP + SSE API (verified live against 1.18.31; PROTOCOL.md §2/§3
// records why this backend targets the server API rather than `opencode
// acp`). The agent spawns and supervises the opencode process itself: this
// package owns its lifecycle end to end, from picking a port through
// restarting it with backoff if it dies to killing it (and anything it
// spawned) on Stop.
package opencode

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"galopin/internal/procreap"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"galopin/internal/attach"
	"galopin/internal/backend"
	"galopin/internal/filediff"
	"galopin/internal/permrules"
	"galopin/packaging"
)

// Config is everything needed to spawn and reach one opencode instance.
type Config struct {
	// AttachmentCacheBytes bounds the tool-image cache (default 64 MiB); the
	// live IT shrinks it to force the re-read path.
	AttachmentCacheBytes int64
	// SSEMaxLineBytes bounds one line of opencode's event stream (default
	// 128 MiB); a longer one is skipped and its session resynced. The live IT
	// lowers it to exercise that path.
	SSEMaxLineBytes int
	// Bin is the opencode binary (default "opencode": resolved via PATH).
	Bin string
	// Hostname/Port are what opencode serve binds. Port 0 picks a free one.
	Hostname string
	Port     int
	// Password is OPENCODE_SERVER_PASSWORD (basic auth, user "opencode").
	// A random one is minted if empty.
	Password string
	// ConfigPath, if set, is exported as OPENCODE_CONFIG so a caller (tests,
	// --opencode-config) can point opencode at a specific config file
	// instead of its usual discovery.
	ConfigPath string
	// Env, if non-nil, replaces the child's environment outright (tests use
	// this for an isolated HOME/XDG_*, and to point at a mock LLM). Nil
	// means inherit os.Environ().
	Env []string
	// OverlayPath, if set, persists the per-session mode/model overlay
	// (opencode has no server-side memory of a session's chosen mode/model
	// across prompts) across agent restarts.
	OverlayPath string
	// StateDir is galopin's own state directory, whose command listing is
	// the baseline the workspace list is diffed against for origin
	// (backend.commands). Empty skips the diff: every non-builtin command
	// then reads as "machine".
	StateDir string
	// TmpDir, if set, is opencode's own TMPDIR, emptied before every start.
	// opencode is a Bun single-file binary that extracts its native
	// libraries (~5 MB of .so each start) into TMPDIR and never removes
	// them; on a machine whose /tmp is tmpfs, a supervisor restarting it
	// would slowly fill RAM. Nothing else lives there between starts.
	TmpDir string
	// ToolsDir, if set, is the directory galopin owns for its own opencode
	// tools (session_list/session_spawn/session_send, tools.go): written at
	// every start and named in OPENCODE_CONFIG_CONTENT (toolsConfig). Empty
	// installs no tools and the agentTools capability is false.
	ToolsDir string
	// ProjectConfig is whether opencode may load a workspace's own config
	// (opencode.json, .opencode/, AGENTS.md). False (the zero value) starts
	// opencode with OPENCODE_DISABLE_PROJECT_CONFIG=1. True loads it, and
	// then the ConfigPath file is also handed over inline as
	// OPENCODE_CONFIG_CONTENT — the layer above the project's — with
	// model/small_model pinned to the gateway, so the repo cannot redirect
	// the provider or pick another default model (see pinnedConfig).
	ProjectConfig bool
	// BackgroundSubagents is whether the machine has the subagent tool. opencode 2
	// runs every subagent in the background and has no switch for it, so false (the
	// zero value) denies the tool outright in the floor (floor.go). Set only from
	// policy.BackgroundSubagentsAllowed.
	BackgroundSubagents bool
	// Protect names the paths whose content must never be read into a diff
	// (galopin's own filediff fallback); nil protects nothing.
	Protect filediff.Protect
	// Permissions supplies the machine's two permission inputs — its own
	// rules and its ceiling — live, so a ceiling tightened while the process
	// runs is seen by the next session, prompt and restart. Nil applies none
	// (opencode's own rules alone, as before the permission pass-through).
	Permissions func() permrules.Layers
	// StartupTimeout bounds Start's wait for the first health check
	// (default 30s). A first run on a cold cache can be slower than that;
	// the integration test overrides it rather than this package assuming
	// every environment is warm.
	StartupTimeout time.Duration
	// BackgroundLimit is how long a background command is waited for (default
	// 6h); Now is the clock it is measured with (default time.Now).
	BackgroundLimit time.Duration
	Now             func() time.Time
	// Logf receives lifecycle-only messages: started, healthy, restarting,
	// exited (R6 — never frame or response bodies).
	Logf func(format string, args ...any)
}

const (
	defaultStartupTimeout = 30 * time.Second
	healthPollEvery       = 200 * time.Millisecond
	restartMinDelay       = time.Second
	restartMaxDelay       = 30 * time.Second
	stopGrace             = 3 * time.Second
)

// Backend is internal/backend.Backend over one supervised opencode
// process.
type Backend struct {
	cfg Config

	// att holds the images tool calls produced (attachments.go).
	att *attach.Store

	// diffs is galopin's own record of edits, the fallback beside opencode's
	// session diff (diffs.go).
	diffs *filediff.Tracker

	client *http.Client
	// longClient carries the calls that legitimately run long — today only
	// POST /session/:id/command, which blocks for the whole turn. The fast
	// CRUD client's doJSONTimeout would cut it off mid-turn.
	longClient *http.Client

	mu      sync.Mutex
	cmd     *exec.Cmd
	exited  chan struct{}
	stopped bool
	// onStart is run at every start of the process (backend.RuleHost).
	onStart func()

	// perm is the permission pass-through's bookkeeping (permissions.go).
	perm permState

	stopCh chan struct{}
	doneCh chan struct{}
	// lifecycle is the context Start was called with: the process's own
	// lifetime. A command's blocking POST runs on it, not on the request
	// context that accepted the run — an op reply must not cancel a turn.
	lifecycle context.Context
	// commandsMu guards the /doc probe's cache: commandsCacheGen is the
	// backend generation the answer belongs to (bumped per supervised
	// start), so a restart re-probes.
	commandsMu  sync.Mutex
	backendGen  int
	commandsGen int
	commandsPtr *bool
	// stateCmdMu/stateCmdBaseline cache the state directory's command
	// listing for the process's lifetime (backend.commands's origin
	// proofs): full entries, so builtin metadata and machine-scope hashes
	// both compare against the same baseline.
	stateCmdMu       sync.Mutex
	stateCmdBaseline map[string]listedCommand
	// markerMu/commandMarkers map a command's minted messageID to the
	// transcript marker, persisted alongside the id map.
	markerMu       sync.Mutex
	commandMarkers map[string]backend.MessageCommand
	// injectMu/injectCh is where backend-generated events enter the
	// Subscribe stream (a late command failure). Nil until Subscribe runs.
	injectMu sync.Mutex
	injectCh chan backend.BackendEvent

	overlayMu sync.Mutex
	overlay   map[string]sessionOverlay
	// droppedBroad is what loadOverlay dropped (see DroppedBroadExceptions).
	droppedBroad []string

	// toolsMu guards the galopin tool relay (tools.go): the loopback server
	// plus its held approvals, and the handler answering the calls.
	toolsMu       sync.Mutex
	tools         *toolPlan
	toolHandlerFn backend.ToolHandler
	// sentMarkers maps a session_send message's minted id to its sender,
	// persisted with the overlay (guarded by markerMu).
	sentMarkers map[string]backend.MessageSender

	// clientMsgMu/clientMessageIDs is the durable half of the
	// clientMessageId mapping (PROTOCOL.md §7): opencode message id ->
	// clientMessageId, persisted alongside the overlay. Since prompt_async
	// takes a minted messageID, Prompt records this half before the POST —
	// exact, not guessed. pendingMu/pendingClientMsg is the transient
	// half — a sessionID -> pendingClaim waiting for the user message to
	// show up in an event, spent at once when the minted id itself turns
	// out to have been honoured — and is not persisted: losing a pending
	// entry to a crash only means one message's id can't be recovered, not
	// a correctness problem.
	clientMsgMu      sync.Mutex
	clientMessageIDs map[string]string
	pendingMu        sync.Mutex
	pendingClientMsg map[string]pendingClaim
	pendingCmd       map[string]pendingCommand

	// jobs is the background commands (jobs.go).
	jobs jobState

	// pluginMu guards installedPlugins (packages installed during this process's
	// lifetime) and pluginInstaller (test seam; nil runs `opencode plugin add`).
	pluginMu         sync.Mutex
	installedPlugins map[string]bool
	pluginInstaller  func(ctx context.Context, pkg string) error

	// asm is the 2.x event adapter's state (v2.go); selMu guards the
	// per-session record of the agent/model/variant last written to opencode
	// and of the plan note's presence.
	asm        *asmState
	prefaceMu  sync.Mutex
	prefaces   map[string]bool
	selMu      sync.Mutex
	selApplied map[string]appliedSel
	planNoteOn map[string]bool

	// modelsMu/modelLimits caches GET /api/model's context-window
	// hints per model id, so Usage events (which only carry token counts)
	// can fill in ContextMax without a request per event.
	modelsMu   sync.Mutex
	modelLimit map[string]int
	// modelsUnsettled is, per folder, the healthyAt of the server start on which
	// a read waited for its models in vain (see modelsGaveUp).
	modelsUnsettled map[string]int64
	// healthyAt is when waitHealthy last saw the server answer: opencode 2.4
	// answers /api/info before it has loaded its providers' models, so an empty
	// model list in the first moments after this is "not loaded yet", not "none".
	healthyAt atomic.Int64 // unix nanos

	// port is the port opencode serve is told to bind. It is cfg.Port when the
	// caller set one, otherwise a picked free port that the supervisor
	// replaces when opencode cannot bind it (autoPort).
	port     atomic.Int32
	autoPort bool

	// lastStderr is the tail of the latest opencode process's stderr, and
	// lastSecrets the secret values to strip from it (guarded by mu).
	lastStderr  *tailBuf
	lastSecrets []string

	// usageMu/sessionUsage remembers each session's latest Usage as it's
	// observed on the event stream (opencode's own session object carries
	// no usage field, only assistant messages do), so session.get/list can
	// answer with it instead of nothing until a caller asks for the full
	// Transcript.
	usageMu      sync.Mutex
	sessionUsage map[string]*backend.Usage
	// sessionModel (under usageMu) is the "provider/model" each session's
	// latest assistant message ran on, as the event stream shows it. A
	// subagent has no model of its own in opencode's session object or in
	// galopin's overlay (it runs on its parent's), so this is the only place
	// session.get can learn what it actually runs on.
	sessionModel map[string]string
}

// appliedSel is the agent, model and variant last written to a session.
type appliedSel struct {
	agent, model, effort string
	// recheck: effort went out while the server did not list the model yet, so
	// the next prompt checks it again.
	recheck bool
}

type sessionOverlay struct {
	// Name is the stand-in title of a session opencode has not named yet: the
	// first words of its first prompt (see promptName). Never shown once
	// opencode's own title exists.
	Name    string `json:"name,omitempty"`
	ModeID  string `json:"modeId,omitempty"`
	ModelID string `json:"modelId,omitempty"`
	// SpawnedBy marks a session_spawn session (PROTOCOL.md §7).
	SpawnedBy *backend.SpawnedBy `json:"spawnedBy,omitempty"`
	// Effort is the model variant id sent with every prompt (opencode's
	// thinking-effort knob), "" for the model's default.
	Effort string `json:"effort,omitempty"`
	// Neutralised records that the one final "everything asks" rule was
	// written to a session whose stored rules came from an older galopin
	// (ADR 0097). Never written again.
	Neutralised bool `json:"neutralised,omitempty"`
	// Selector is the Plan(deny)/Ask/Allow choice and the exceptions of a ROOT
	// session (session.setPermissionMode, "always allow"). galopin's own state:
	// it survives a restart and is never written to opencode.
	// A subagent has none: it follows its root's.
	Selector permrules.Selector `json:"selector,omitempty"`
}

// New builds a Backend. Start must be called before any other method.
func New(cfg Config) *Backend {
	if cfg.Bin == "" {
		cfg.Bin = "opencode"
	}
	if cfg.Hostname == "" {
		cfg.Hostname = "127.0.0.1"
	}
	if cfg.Logf == nil {
		cfg.Logf = func(string, ...any) {}
	}
	b := &Backend{
		cfg:              cfg,
		att:              attach.New(cfg.AttachmentCacheBytes),
		diffs:            filediff.New(cfg.Protect),
		client:           &http.Client{},
		longClient:       &http.Client{},
		overlay:          map[string]sessionOverlay{},
		clientMessageIDs: map[string]string{},
		pendingClientMsg: map[string]pendingClaim{},
		pendingCmd:       map[string]pendingCommand{},
		modelLimit:       map[string]int{},
		asm:              newAsmState(),
		selApplied:       map[string]appliedSel{},
		planNoteOn:       map[string]bool{},
		sessionUsage:     map[string]*backend.Usage{},
		sessionModel:     map[string]string{},
		commandMarkers:   map[string]backend.MessageCommand{},
		jobs:             jobState{jobs: map[string]shellJob{}, dirs: map[string]string{}, sent: map[string]backend.BackgroundWork{}},
	}
	b.asm.isPreface = b.isPreface
	b.port.Store(int32(cfg.Port))
	return b
}

// ID/Version implement backend.Backend. Version is the opencode release
// the live integration tests are pinned to (packaging/opencode-version,
// embedded): hello reports it, and the capability probe never consults it.
func (b *Backend) ID() string      { return "opencode" }
func (b *Backend) Version() string { return packaging.OpencodeVersion() }

// lifecycleContext returns the context Start was called with, or ok=false
// when Start has not completed (or was never called).
func (b *Backend) lifecycleContext() (context.Context, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.lifecycle == nil {
		return nil, false
	}
	return b.lifecycle, true
}

// pickPort is how Start and the supervisor choose a port; a var so a test can
// make the pick collide the way a real one does.
var pickPort = pickFreePort

// pickFreePort asks the kernel for a free loopback port. The port is free only
// at the moment it is returned: anything on the box may take it before
// opencode binds it (including this process's own outbound connections, whose
// source ports come from the same range), which is why the supervisor picks
// again when opencode dies before it ever served.
func pickFreePort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

func randomHex(n int) (string, error) {
	raw := make([]byte, n)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw), nil
}

// ResolveBin turns a bare opencode binary name into a path: PATH first (the
// ordinary case), then the opencode installer's own directory:
// opencode.ai/install puts the binary in $HOME/.opencode/bin and only joins it
// to PATH via the rc files, so a shell that just installed it (galopin's
// printed one-liner does exactly that) cannot see it until the next login.
// Falling back here is what makes the fresh-machine one-liner work in one
// shot, without an export step. A name with a slash is returned as is.
func ResolveBin(bin string) (string, error) {
	if strings.ContainsRune(bin, '/') {
		return bin, nil
	}
	if resolved, err := exec.LookPath(bin); err == nil {
		return resolved, nil
	}
	home, homeErr := os.UserHomeDir()
	if homeErr != nil {
		return "", fmt.Errorf(
			"opencode: the %q binary was not found on PATH — galopin runs it as its agent; install it first (https://opencode.ai/install) or point --opencode-bin at it",
			bin,
		)
	}
	if candidate := filepath.Join(home, ".opencode", "bin", "opencode"); fileExecutable(candidate) {
		return candidate, nil
	}
	return "", fmt.Errorf(
		"opencode: the %q binary was not found on PATH or in $HOME/.opencode/bin — galopin runs it as its agent; install it first (https://opencode.ai/install) or point --opencode-bin at it",
		bin,
	)
}

// Start picks a port and password if not already set, launches the
// supervise loop, and waits for the first health check to pass.
//
// A bare cfg.Bin name is resolved against PATH here, before any loop: a
// missing binary is a permanent condition, and letting the supervise loop
// find out per attempt (exec reports it from Wait, after the process table
// entry exists) burns the whole backoff ladder on a machine that can never
// come healthy. The absolute-path case keeps exec's own check: the file
// being gone between Start and the first launch is the restart loop's
// problem, not a startup one.
func (b *Backend) Start(ctx context.Context) error {
	bin, err := ResolveBin(b.cfg.Bin)
	if err != nil {
		return err
	}
	b.cfg.Bin = bin
	if err := requireMajor2(bin); err != nil {
		return err
	}
	if b.cfg.Port == 0 {
		port, err := pickPort()
		if err != nil {
			return fmt.Errorf("opencode: picking a port: %w", err)
		}
		b.port.Store(int32(port))
		b.autoPort = true
	}
	if b.cfg.Password == "" {
		pw, err := randomHex(16)
		if err != nil {
			return fmt.Errorf("opencode: minting server password: %w", err)
		}
		b.cfg.Password = pw
	}
	if err := b.loadOverlay(); err != nil {
		return err
	}
	if err := b.startTools(); err != nil {
		return err
	}
	// Written again at every launch of the process; a failure here fails the start.
	if b.cfg.Permissions != nil {
		if _, err := writeFloorPlugin(b.cfg); err != nil {
			return fmt.Errorf("opencode: %w", err)
		}
	}
	b.mu.Lock()
	b.lifecycle = ctx
	b.mu.Unlock()

	b.stopCh = make(chan struct{})
	b.doneCh = make(chan struct{})
	go b.superviseLoop(ctx)

	timeout := b.cfg.StartupTimeout
	if timeout == 0 {
		timeout = defaultStartupTimeout
	}
	if err := b.waitHealthy(ctx, timeout); err != nil {
		return err
	}
	b.cfg.Logf("opencode: healthy on %s", b.baseURL())
	if b.cfg.Permissions != nil {
		b.checkFloor(ctx)
	}
	return nil
}

func (b *Backend) baseURL() string {
	return fmt.Sprintf("http://%s:%d", b.cfg.Hostname, b.port.Load())
}

// fileExecutable reports whether stat succeeds and any executable bit is
// set — the check LookPath would do, against a path we constructed.
func fileExecutable(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && info.Mode()&0o111 != 0
}

// superviseLoop keeps opencode running: launch, wait for it to exit, and —
// unless Stop was called — relaunch after a backoff.
func (b *Backend) superviseLoop(ctx context.Context) {
	defer close(b.doneCh)
	delay := restartMinDelay
	first := true
	for {
		select {
		case <-ctx.Done():
			return
		case <-b.stopCh:
			return
		default:
		}
		startedAt := time.Now()
		err := b.runOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-b.stopCh:
			return
		default:
		}
		b.mu.Lock()
		tail, secrets := b.lastStderr, b.lastSecrets
		b.mu.Unlock()
		if tail != nil {
			if t := redactSecrets(tail.tail(), secrets...); t != "" {
				b.cfg.Logf("warning: opencode (port %d) exited (%v) without being asked to; its last stderr:\n%s", b.port.Load(), err, t)
			}
		}
		if b.autoPort && b.healthyAt.Load() < startedAt.UnixNano() {
			// It died without ever answering. The usual cause is a port that
			// was free when picked and is taken now (opencode exits 1 on
			// EADDRINUSE, and would on every retry of the same port), so
			// ask for another.
			if port, perr := pickPort(); perr == nil && int32(port) != b.port.Load() {
				b.cfg.Logf("opencode: port %d may be taken, trying %d", b.port.Load(), port)
				b.port.Store(int32(port))
			}
		}
		if !first {
			b.cfg.Logf("opencode: exited (%v), restarting in %s", err, delay)
		} else {
			b.cfg.Logf("opencode: exited before becoming healthy (%v), retrying in %s", err, delay)
		}
		first = false
		select {
		case <-ctx.Done():
			return
		case <-b.stopCh:
			return
		case <-time.After(delay):
		}
		delay *= 2
		if delay > restartMaxDelay {
			delay = restartMaxDelay
		}
	}
}

// childEnv is the environment of an opencode child, shared by the supervised
// `opencode serve` (runOnce adds the server password and the tool relay
// variables) and the interactive one `galopin launch opencode` starts
// (LaunchEnv): the machine's own opencode.json as OPENCODE_CONFIG, TMPDIR,
// the project-config and background-subagent switches, and the permission
// floor (plus the pinned gateway config when project config is loaded) and its
// permission plugin (written here, floorplugin.go) as OPENCODE_CONFIG_CONTENT.
func childEnv(cfg Config) ([]string, error) {
	env := cfg.Env
	if env == nil {
		env = os.Environ()
	}
	env = append([]string{}, env...)
	if cfg.TmpDir != "" {
		// The previous start's extracted libraries are dead now: clear them.
		if err := os.RemoveAll(cfg.TmpDir); err != nil {
			return nil, fmt.Errorf("clearing opencode's temp dir: %w", err)
		}
		if err := os.MkdirAll(cfg.TmpDir, 0o700); err != nil {
			return nil, fmt.Errorf("creating opencode's temp dir: %w", err)
		}
		kept := env[:0]
		for _, kv := range env {
			if !strings.HasPrefix(kv, "TMPDIR=") {
				kept = append(kept, kv)
			}
		}
		env = append(kept, "TMPDIR="+cfg.TmpDir)
	}
	if cfg.ConfigPath != "" {
		env = append(env, "OPENCODE_CONFIG="+cfg.ConfigPath)
	}
	// The project-config and background-subagent switches are galopin's
	// alone: an inherited value (a repo's .envrc, say) never decides them.
	env = stripChildSwitches(env)
	// 2.3 has no switch for background subagents: a machine that does not
	// allow them denies the subagent tool in the floor (floor.go).
	// OPENCODE_CONFIG_CONTENT is the layer above every file, a project's
	// included. It carries the pinned gateway config when the machine loads
	// project config, and always the permission floor: the ceiling restated as
	// agent-level rules, rebuilt from the current policy at every start (see
	// permrules.Floor for why it is agent-level and why only some agents get
	// an entry).
	var content map[string]any
	// A models map written under 1.x states no input modalities, and opencode 2
	// then assumes the model takes images: say text only for those, in the
	// content layer, so a machine enrolled before the upgrade needs no re-enroll.
	fix := textOnlyModalities(cfg.ConfigPath)
	// opencode 2 ships the todo tool off in every build (the Tasks pane has
	// nothing to show without it); it asks for no permission and only edits the
	// session's own list, so galopin opts in for every start.
	fix = mergeConfig(todoToolConfig(), fix)
	fix = mergeConfig(fix, automationsOffConfig())
	if tools := toolsConfig(cfg.ToolsDir); tools != nil {
		fix = mergeConfig(fix, tools)
	}
	if !cfg.ProjectConfig {
		env = append(env, "OPENCODE_DISABLE_PROJECT_CONFIG=1", "OPENCODE_CONFIG_PROJECT_DISABLE=1")
	} else if cfg.ConfigPath != "" {
		pinned, err := pinnedConfig(cfg.ConfigPath)
		if err != nil {
			return nil, fmt.Errorf("pinning the gateway config: %w", err)
		}
		var pinnedMap map[string]any
		if err := json.Unmarshal([]byte(pinned), &pinnedMap); err != nil {
			return nil, fmt.Errorf("pinning the gateway config: %w", err)
		}
		content = pinnedMap
	}
	if cfg.Permissions != nil || content != nil {
		// `plugins` is an array, so it is joined by hand: any plugins in the
		// user/machine opencode.json (via pinnedConfig or read directly when
		// ProjectConfig is off), galopin's tools, then the permission plugin.
		var basePlugins any
		if content != nil {
			basePlugins = content["plugins"]
		} else {
			basePlugins = configPlugins(cfg.ConfigPath)
		}
		plugins := []any{basePlugins, fix["plugins"]}
		if cfg.Permissions != nil {
			dir, err := writeFloorPlugin(cfg)
			if err != nil {
				return nil, err
			}
			plugins = append(plugins, []any{map[string]any{"package": dir}})
		}
		content = mergeConfig(fix, content)
		if joined := joinPlugins(plugins...); joined != nil {
			content["plugins"] = joined
		}
		body, err := floorConfigFor(cfg, content, fileDenies(cfg.ConfigPath))
		if err != nil {
			return nil, fmt.Errorf("building the permission floor: %w", err)
		}
		env = append(env, "OPENCODE_CONFIG_CONTENT="+body)
	} else if fix != nil || !cfg.BackgroundSubagents {
		// No floor, but still facts opencode needs: the modalities fix, and for a
		// machine that does not allow background subagents (opencode 2.3 has no
		// foreground form) no subagent tool at all.
		extra := map[string]any{}
		if fix != nil {
			extra = fix
		}
		if !cfg.BackgroundSubagents {
			extra["permissions"] = []map[string]string{{"action": "subagent", "resource": "*", "effect": "deny"}}
		}
		body, _ := json.Marshal(extra)
		env = append(env, "OPENCODE_CONFIG_CONTENT="+string(body))
	}
	return env, nil
}

func (b *Backend) runOnce(ctx context.Context) error {
	// 2.x has no --pure: OPENCODE_DISABLE_PROJECT_CONFIG (set by childEnv) is
	// the one switch, and it also keeps a repo's .opencode/plugins from loading.
	args := []string{"serve", "--hostname", b.cfg.Hostname, "--port", fmt.Sprint(b.port.Load())}
	cmd := exec.Command(b.cfg.Bin, args...)
	env, err := childEnv(b.cfg)
	if err != nil {
		return err
	}
	env = append(env, "OPENCODE_SERVER_PASSWORD="+b.cfg.Password)
	env = append(env, b.toolEnv()...)
	cmd.Env = env
	cmd.Stdout = nil
	// Only a bounded tail is kept, and only logged if opencode dies (see
	// superviseLoop): stderr is chatty while it runs.
	errTail := &tailBuf{}
	cmd.Stderr = errTail
	b.mu.Lock()
	b.lastStderr = errTail
	b.lastSecrets = secretEnvValues(env)
	b.mu.Unlock()
	setProcAttrs(cmd)

	b.spawning()
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("starting opencode: %w", err)
	}
	procreap.Track(cmd)
	// A new process is a new server: the cached /doc probe answer belongs to
	// the previous one, so the next capabilities() call re-probes.
	b.commandsMu.Lock()
	b.backendGen++
	b.commandsMu.Unlock()
	b.processStarted()
	exited := make(chan struct{})
	b.mu.Lock()
	b.cmd = cmd
	b.exited = exited
	b.mu.Unlock()

	err = cmd.Wait()
	close(exited)
	b.mu.Lock()
	b.cmd = nil
	b.mu.Unlock()
	return err
}

// stripChildSwitches drops the opencode switches galopin owns outright, so
// an inherited value never decides them. The background-subagent flag is
// then set only from Config.BackgroundSubagents (fail-closed: absent means
// opencode refuses background:true inside the task tool).
func stripChildSwitches(env []string) []string {
	kept := env[:0]
	for _, kv := range env {
		// opencode 2 reads OPENCODE_CONFIG_PROJECT_DISABLE first and the other name only when it
		// is unset: an inherited value of either must never decide, and both are set below.
		if !strings.HasPrefix(kv, "OPENCODE_DISABLE_PROJECT_CONFIG=") && !strings.HasPrefix(kv, "OPENCODE_CONFIG_PROJECT_DISABLE=") && !strings.HasPrefix(kv, "OPENCODE_CONFIG_CONTENT=") && !strings.HasPrefix(kv, "GALOPIN_BACKGROUND_SUBAGENTS=") {
			kept = append(kept, kv)
		}
	}
	return kept
}

func (b *Backend) waitHealthy(ctx context.Context, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		// Read the port each time: the supervisor swaps it when opencode
		// could not bind the one it was given.
		url := b.baseURL() + "/api/info"
		// Each attempt gets its own short deadline, not the caller's whole
		// timeout: a single hung connection attempt (found live — a request
		// that never completed even though the server answered a fresh curl
		// instantly moments later) must not stall every later attempt behind
		// it. A fresh request each iteration also means a bad pooled
		// connection doesn't keep getting reused.
		attemptCtx, cancel := context.WithTimeout(ctx, healthPollEvery*10)
		req, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, url, nil)
		if err == nil {
			req.SetBasicAuth("opencode", b.cfg.Password)
			resp, doErr := b.client.Do(req)
			if doErr == nil {
				resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					cancel()
					b.healthyAt.Store(time.Now().UnixNano())
					return nil
				}
			}
		}
		cancel()
		if time.Now().After(deadline) {
			return fmt.Errorf("opencode: did not become healthy within %s", timeout)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(healthPollEvery):
		}
	}
}

// Stop asks the supervise loop to stop restarting, then SIGTERMs the
// current process (group), escalating to SIGKILL after stopGrace if it
// hasn't exited. Idempotent; safe to call even if Start never completed.
func (b *Backend) Stop() error {
	b.mu.Lock()
	if b.stopped {
		b.mu.Unlock()
		return nil
	}
	b.stopped = true
	stopCh, doneCh := b.stopCh, b.doneCh
	cmd, exited := b.cmd, b.exited
	b.mu.Unlock()

	b.stopWatching()
	b.forgetJobs("") // stops the age timer

	if stopCh != nil {
		close(stopCh)
	}
	if cmd != nil && cmd.Process != nil {
		signalGroupTerm(cmd)
		select {
		case <-exited:
		case <-time.After(stopGrace):
			signalGroupKill(cmd)
			<-exited
		}
	}
	if doneCh != nil {
		<-doneCh
	}
	b.stopTools()
	return b.saveOverlay()
}

// requireMajor2 refuses an opencode older than 2.0: this galopin speaks the
// 2.x server API, which a 1.x server does not serve, so starting one would only
// end in "did not become healthy" 30 seconds later. A binary whose version
// cannot be read (a test double) is let through.
func requireMajor2(bin string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--version").Output()
	if err != nil {
		return nil
	}
	v := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(string(out)), "opencode "), "v")
	major, _, _ := strings.Cut(v, ".")
	if n, err := strconv.Atoi(major); err == nil && n < 2 {
		return fmt.Errorf("opencode %s is installed, but this galopin needs opencode %s (the 2.x server API): "+
			"run `npm i -g @opencode/cli@%[2]s`, or re-run the installer with --with-opencode (agent/README.md, \"opencode releases\")",
			v, packaging.OpencodeVersion())
	}
	return nil
}

// textOnlyModalities is a config fragment giving every gateway model of the
// machine's opencode.json that states no input modalities `["text"]`, nil when
// there is nothing to say.
func textOnlyModalities(path string) map[string]any {
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var cfg map[string]any
	if json.Unmarshal(raw, &cfg) != nil {
		return nil
	}
	providers, _ := cfg["provider"].(map[string]any)
	gw, _ := providers[gatewayProviderID].(map[string]any)
	models, _ := gw["models"].(map[string]any)
	fix := map[string]any{}
	for id, m := range models {
		mm, _ := m.(map[string]any)
		if _, has := mm["modalities"]; has {
			continue
		}
		fix[id] = map[string]any{"modalities": map[string]any{"input": []string{"text"}}}
	}
	if len(fix) == 0 {
		return nil
	}
	return map[string]any{"provider": map[string]any{gatewayProviderID: map[string]any{"models": fix}}}
}

// toolsConfig points opencode at galopin's plugin and skill directory. 2.x
// takes OPENCODE_CONFIG_DIR as THE global config directory (1.x added to it), so
// setting it would hide the user's own ~/.config/opencode (their commands,
// agents and skills): the directories are named in config instead.
func toolsConfig(toolsDir string) map[string]any {
	if toolsDir == "" {
		return nil
	}
	return map[string]any{
		"plugins": []any{map[string]any{"package": filepath.Join(toolsDir, "plugins", "galopin-tools")}},
		"skills":  []any{filepath.Join(toolsDir, "skills")},
	}
}

// todoToolConfig is the config fragment that turns on opencode 2's todowrite
// tool (`experimental.todo`, off by default; verified against 2.5.1), and on
// `experimental.subagent_join` (verified against 2.6.0): a subagent reports to
// its parent only when its own background commands are done, and the shell
// tool takes `persistent: true` for one meant to outlive the task.
func todoToolConfig() map[string]any {
	return map[string]any{"experimental": map[string]any{"todo": true, "subagent_join": true}}
}

// automationsOffConfig turns off opencode's own scheduled automations: they act
// without asking and run later with no one there (Cerea's schedules do that job).
func automationsOffConfig() map[string]any {
	return map[string]any{"automations": false}
}

// configPlugins reads the top-level `plugins` array from the machine's opencode.json
// so plugins added via `opencode plugin add` are kept when OPENCODE_CONFIG_CONTENT
// overlays galopin's own tools and floor plugins.
func configPlugins(path string) any {
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var cfg map[string]any
	if json.Unmarshal(raw, &cfg) != nil {
		return nil
	}
	return cfg["plugins"]
}

// installPlugins installs any requested opencode plugin packages not yet installed
// by this process. Each package is installed via `opencode plugin add <pkg>` with
// no shell and with OPENCODE_CONFIG pointing at this backend's config file.
func (b *Backend) installPlugins(ctx context.Context, plugins []string) error {
	clean, err := backend.NormalizePlugins(plugins)
	if err != nil || len(clean) == 0 {
		return err
	}
	for _, pkg := range clean {
		b.pluginMu.Lock()
		already := b.installedPlugins[pkg]
		installer := b.pluginInstaller
		b.pluginMu.Unlock()
		if already {
			continue
		}
		if installer != nil {
			if err := installer(ctx, pkg); err != nil {
				return fmt.Errorf("installing opencode plugin %q: %w", pkg, err)
			}
		} else if err := b.runPluginAdd(ctx, pkg); err != nil {
			return fmt.Errorf("installing opencode plugin %q: %w", pkg, err)
		}
		b.pluginMu.Lock()
		if b.installedPlugins == nil {
			b.installedPlugins = map[string]bool{}
		}
		b.installedPlugins[pkg] = true
		b.pluginMu.Unlock()
	}
	return nil
}

func (b *Backend) runPluginAdd(ctx context.Context, pkg string) error {
	installCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(installCtx, b.cfg.Bin, "plugin", "add", pkg)
	baseEnv := b.cfg.Env
	if baseEnv == nil {
		baseEnv = os.Environ()
	}
	env := make([]string, 0, len(baseEnv)+2)
	for _, kv := range baseEnv {
		if strings.HasPrefix(kv, "OPENCODE_CONFIG_CONTENT=") || strings.HasPrefix(kv, "OPENCODE_CONFIG=") {
			continue
		}
		if b.cfg.TmpDir != "" && strings.HasPrefix(kv, "TMPDIR=") {
			continue
		}
		env = append(env, kv)
	}
	if b.cfg.ConfigPath != "" {
		env = append(env, "OPENCODE_CONFIG="+b.cfg.ConfigPath)
	}
	if b.cfg.TmpDir != "" {
		env = append(env, "TMPDIR="+b.cfg.TmpDir)
	}
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 400 {
			msg = msg[len(msg)-400:]
		}
		if msg != "" {
			return fmt.Errorf("%v: %s", err, msg)
		}
		return err
	}
	return nil
}
