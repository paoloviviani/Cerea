package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/policy"
	"galopin/packaging"
)

const launchUsage = `galopin launch — start your own interactive tool the way galopin sets it up,
without connecting to Cerea.

Usage:
  galopin launch opencode [options] [-- opencode arguments…]
  galopin launch goose    [options] [-- goose arguments…]
  galopin launch vibe     [options] [-- vibe arguments…]
  galopin launch claude   [options] [-- claude arguments…]

Starts opencode in the current directory with the opencode.json 'galopin
enroll' wrote, through the same local proxy (so the same gateway, billing
group and refreshed credential), the same TMPDIR handling and the same
project-config setting as the opencode 'galopin run' supervises. It does not
dial Cerea: no pairing, no machine link, nothing in the Agents panel.

  --creds PATH       Credential file (default <config-dir>/galopin/
                     credentials.json).
  --state-dir PATH   Where policy.json lives (default: beside --creds).
  --opencode PATH    The opencode binary to run (default: 'opencode' on PATH,
                     then $HOME/.opencode/bin). A different version from the
                     one galopin is tested against is warned about, not
                     refused.
  --port PORT        Proxy port (default: the one enroll recorded).

Everything after the options (use -- before opencode's own flags) is passed to
opencode unchanged. galopin's exit code is opencode's.

The proxy: if 'galopin run' or 'galopin serve' already listens on the port it
is reused; otherwise galopin starts one for the lifetime of this opencode and
stops it when opencode exits.

Not supervised: opencode's own permission prompts reach you in its TUI (every
tool call asks), but nothing answers for galopin, so galopin's protections for
its own state, the Plan/Ask/Auto modes and the approval model log do not
apply. Provider API keys in your environment (ANTHROPIC_API_KEY, OPENAI_API_KEY, …) are removed
from opencode's environment so nothing is billed outside the gateway.

Connectors, always on: the launched tool gets one extra MCP server, "Cerea
connectors", in its temporary config (claude: a --mcp-config file merged with your
own MCP servers; opencode: the config layer launch already uses; goose and vibe:
their temporary configs). It is served by this launch on a loopback port behind a
random per-launch secret and stops when the tool exits. It offers this computer's
own connectors (mcp.json) and your Cerea connectors while the Workspace switch "Apps
on my computers may use these connectors too" is on (that switch is the consent; off,
Cerea offers none). Cerea's connectors travel over the machine link, which only a
running 'galopin run' (or the service) holds, so launch forwards to it; without one
only this computer's connectors are offered. One stderr line says what is available.
Calls follow the tool's OWN approval rules: convenience, not enforcement. galopin's
Plan/Ask/Allow and approval model log do not apply.

'galopin setup TOOL' installs a TOOL-galopin command, a shorter way to type this.

The tool never holds this machine's long-lived proxy secret: it gets a random
one for this launch, valid until the tool exits (a running 'galopin run' or
'serve' of this version takes it; an older one is told to restart: galopin says
so and stops). The proxy also drops any credential
header the tool sends (X-Api-Key, Anthropic-Api-Key, ...), and a reused proxy
is identified by a challenge that sends it no secret. --model is taken as
given for goose, vibe and claude: no model discovery, and a name the gateway
does not know fails when the tool first calls it. The tool's TMPDIR is a
private directory that is removed when it exits (and swept if galopin was
killed).

goose: 'galopin launch goose [--goose PATH] [--model ID] [--creds PATH]
[--state-dir PATH] [--port PORT] [-- goose arguments…]'. Runs 'goose session' (or
your arguments; one starting with '-' follows 'session') with a temporary goose config directory (GOOSE_PATH_ROOT) that
holds the same provider galopin's supervised goose uses (the gateway's models
through the local proxy) and the default model (first chat model, or --model).
Your own goose config, extensions and keys are not read or written, and the
temporary directory is removed at exit; your session store is linked, so
'goose session --resume' sees your history. goose runs in approve mode (asks
before each tool call, in the terminal), keyring and telemetry off. Binary:
--goose, then the copy galopin installed, then goose on PATH; a version other
than the tested one only warns. galopin's protected paths, Plan/Ask/Auto and the
approval model log do not apply.

vibe: 'galopin launch vibe [--vibe PATH] [--model ID] [--creds PATH]
[--state-dir PATH] [--port PORT] [-- vibe arguments…]'. Runs Mistral Vibe with a
temporary VIBE_HOME holding galopin's supervised-engine config: the gateway's
models through the local proxy, the chosen model active (--model, else the first
chat model),
telemetry, update checks and the model catalogue off, every file and shell tool
asking first, auto-approve refused. Your own ~/.vibe (config, trusted folders,
sessions; its Mistral sign-in only as said below) is not read or written and the temporary home is removed at
exit, so Vibe's sessions are not kept and each project's trust prompt appears
afresh. VIBE_* and provider keys are stripped from the environment. On a computer
enrolled with --engine vibe --allow-opencode-provider, the models of your own
Mistral plan are offered too, marked (your Mistral account), and Vibe's web search is on (unless
turned off with 'galopin policy set --no-vibe-search'), once you are signed in to Mistral: in Vibe itself, or with 'galopin
launch vibe -- --setup'. Both are billed to that account. The sign-in is the one agent
sessions use, in the system keyring or, on a Linux computer without one, in ~/.vibe
(mode 600). The other providers in your own Vibe config (~/.vibe/config.toml) are
offered too, with their models. --model names a model of the gateway, or one of your
own by its id (own-account-..., PROVIDER/MODEL). Binary:
--vibe, then vibe on PATH, then the copy galopin installed. galopin's protected
paths, Plan/Ask/Auto and the approval model log do not apply.

claude: 'galopin launch claude [--claude PATH] [--model ID] [--small-model ID]
[--creds PATH] [--state-dir PATH] [--port PORT] [-- claude arguments…]'. Runs
Claude Code with ANTHROPIC_BASE_URL set to the local proxy (the gateway's
Anthropic Messages endpoint) and ANTHROPIC_AUTH_TOKEN set to the proxy's
secret, so the real credential never reaches it. --model (default: the first
chat model) is used for the main and sub-agent models; --small-model (default:
the same) for the haiku/small-fast slot. CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
DISABLE_AUTOUPDATER and DISABLE_TELEMETRY are set, and ANTHROPIC_API_KEY and
other providers' keys and routes (Bedrock, Vertex, ...) are removed. The same
settings go in a temporary file given as --settings, so they outrank an 'env'
block in your own settings; ~/.claude/settings.json and ~/.claude.json are not
modified, and the rest of your Claude Code configuration (permissions, hooks,
MCP servers, memory) applies as usual. No Claude Code version is pinned: its
version is printed, nothing is checked. Anthropic-hosted server tools (such as
web search) may not work through the gateway.
galopin's protected paths, Plan/Ask/Auto and the approval model log do not
apply.
`

// launchOptions is what 'galopin launch opencode' needs; split from the flag
// parsing so tests can drive it with a fake opencode.
type launchOptions struct {
	credsPath   string
	stateDir    string
	opencodeBin string
	gooseBin    string // --goose
	vibeBin     string // --vibe
	claudeBin   string // --claude
	model       string // --model (goose, vibe, claude)
	smallModel  string // --small-model (claude)
	port        int
	args        []string // handed to opencode unchanged
	stderr      io.Writer
	env         []string // base environment (nil: os.Environ())
}

const launchSupported = "opencode, goose, vibe, claude"

func runLaunch(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "-help" || args[0] == "--help" {
		fmt.Fprint(os.Stderr, launchUsage)
		if len(args) == 0 {
			return exitError{code: 2, err: errors.New("launch: which tool? (supported: " + launchSupported + ")")}
		}
		return nil
	}
	tool, rest := args[0], args[1:]
	var run func(context.Context, launchOptions) error
	switch tool {
	case "opencode":
		run = launchOpencode
	case "goose":
		run = launchGoose
	case "vibe":
		run = launchVibe
	case "claude":
		run = launchClaude
	default:
		return exitError{code: 2, err: fmt.Errorf("launch: unknown tool %q (supported: %s)", tool, launchSupported)}
	}
	opts, err := parseLaunchArgs(tool, rest)
	if err != nil {
		return err
	}
	if os.Getenv(launchDepthEnv) != "" {
		return fmt.Errorf("launch %s: already inside a 'galopin launch' (a command 'galopin setup %s' wrote, found again from inside the tool?): refusing to start galopin within galopin", tool, tool)
	}
	addToolDirsToPath()
	_ = os.Setenv(launchDepthEnv, "1")
	defer os.Unsetenv(launchDepthEnv)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	return run(ctx, opts)
}

// addToolDirsToPath appends the usual places tools are installed in to PATH: the
// desktop app starts 'launch' with the short PATH an app gets from the Dock, and
// what it lists as installed (desktop/src/main/galopinInfo.ts, the same
// directories) must be found, as must the node a script tool starts with.
// Appended, so the user's own PATH still decides.
func addToolDirsToPath() {
	dirs := []string{"/opt/homebrew/bin", "/usr/local/bin"}
	if home, err := os.UserHomeDir(); err == nil {
		dirs = append([]string{filepath.Join(home, ".opencode", "bin"), filepath.Join(home, ".local", "bin")}, dirs...)
		dirs = append(dirs, filepath.Join(home, ".claude", "local"))
	}
	have := filepath.SplitList(os.Getenv("PATH"))
	for _, d := range dirs {
		if !slices.Contains(have, d) {
			have = append(have, d)
		}
	}
	_ = os.Setenv("PATH", strings.Join(have, string(os.PathListSeparator)))
}

// parseLaunchArgs reads galopin's own options of 'launch TOOL'; everything after
// the options (or after --) is the tool's.
func parseLaunchArgs(tool string, rest []string) (launchOptions, error) {
	fs := flagSetWithHelp("launch "+tool, launchUsage)
	opts := launchOptions{stderr: os.Stderr}
	fs.StringVar(&opts.credsPath, "creds", "", "")
	fs.StringVar(&opts.stateDir, "state-dir", "", "")
	fs.IntVar(&opts.port, "port", 0, "")
	switch tool {
	case "opencode":
		fs.StringVar(&opts.opencodeBin, "opencode", "opencode", "")
	case "goose":
		fs.StringVar(&opts.gooseBin, "goose", "", "")
		fs.StringVar(&opts.model, "model", "", "")
	case "vibe":
		fs.StringVar(&opts.vibeBin, "vibe", "", "")
		fs.StringVar(&opts.model, "model", "", "")
	case "claude":
		fs.StringVar(&opts.claudeBin, "claude", "", "")
		fs.StringVar(&opts.model, "model", "", "")
		fs.StringVar(&opts.smallModel, "small-model", "", "")
	}
	if err := fs.Parse(rest); err != nil {
		return opts, err
	}
	opts.args = fs.Args()
	return opts, nil
}

// launchSession is what every 'galopin launch' tool shares: the enrolled
// credentials, the policy, and a local proxy that lives as long as the tool.
type launchSession struct {
	creds     *credentials
	credsPath string
	stateDir  string
	pol       policy.Policy
	port      int
	logf      func(string, ...any)
	stopProxy func()
	// toolSecret is what the launched tool presents to the proxy: a random
	// per-launch secret, valid while this process lives.
	toolSecret string
	dropSecret func()
}

func (ls *launchSession) close() {
	if ls.dropSecret != nil {
		ls.dropSecret()
	}
	ls.stopProxy()
}

// shimAddr is the proxy's address as the launched tool dials it.
func (ls *launchSession) shimAddr() string { return fmt.Sprintf("127.0.0.1:%d", ls.port) }

// startLaunch loads what 'enroll' wrote and makes sure the proxy answers.
func startLaunch(opts launchOptions) (*launchSession, error) {
	logw := opts.stderr
	if logw == nil {
		logw = io.Discard
	}
	ls := &launchSession{logf: func(format string, args ...any) { fmt.Fprintf(logw, "galopin: "+format+"\n", args...) }}
	credsPath := opts.credsPath
	if credsPath == "" {
		if err := migrateLegacyState(); err != nil {
			return nil, err
		}
		p, err := pickCredsPath(opts.stateDir)
		if err != nil {
			return nil, err
		}
		credsPath = p
	}
	creds, err := loadCredentials(credsPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, errors.New("this machine is not enrolled: run 'galopin enroll' first")
		}
		return nil, err
	}
	if creds.Gateway == "" {
		return nil, errors.New("creds file has no gateway: re-run 'galopin enroll'")
	}
	if creds.ShimSecret == "" {
		return nil, errors.New("creds file has no shim secret: re-run 'galopin enroll'")
	}
	stateDir := resolveStateDir(opts.stateDir, credsPath)
	pol, err := loadMachinePolicy(stateDir, creds)
	if err != nil {
		return nil, err
	}
	ls.creds, ls.credsPath, ls.stateDir, ls.pol = creds, credsPath, stateDir, pol
	sweepStaleLaunchDirs(stateDir)
	return ls, nil
}

// startProxy reuses a running galopin proxy or starts one for this session.
func (ls *launchSession) startProxy(opts launchOptions) error {
	port := opts.port
	if port == 0 {
		port = ls.creds.ShimPort
	}
	if port == 0 {
		port = defaultShimPort
	}
	stop, sh, err := ensureProxyShim(ls.creds, ls.credsPath, port, ls.logf)
	if err != nil {
		return err
	}
	ls.port, ls.stopProxy = port, stop
	sec, err := newLaunchSecret()
	if err != nil {
		stop()
		return err
	}
	if sh != nil {
		if err := sh.addLaunchSecret(sec, os.Getpid()); err != nil {
			stop()
			return err
		}
		ls.toolSecret, ls.dropSecret = sec, func() { sh.dropLaunchSecret(sec) }
		return nil
	}
	ls.logf("using the proxy already listening on 127.0.0.1:%d", port)
	drop, err := registerLaunchSecret(ls.shimAddr(), ls.creds.ShimSecret, sec)
	if err != nil {
		return fmt.Errorf("registering this launch with the running proxy: %w", err)
	}
	ls.toolSecret, ls.dropSecret = sec, drop
	return nil
}

// launchOpencode runs the interactive opencode to completion and returns an
// exitError carrying its exit code when that is not zero.
func launchOpencode(ctx context.Context, opts launchOptions) error {
	ls, err := startLaunch(opts)
	if err != nil {
		return err
	}
	logf, creds, stateDir, pol := ls.logf, ls.creds, ls.stateDir, ls.pol
	// The opencode.json enroll recorded, when there is one. A machine whose
	// engine is not opencode (vibe, goose) records none by design: launch then
	// builds a temporary one below, like `launch vibe` does for its own config.
	configPath, warning := resolveOpencodeConfig("", creds)
	tempConfig := configPath == "" && creds.OpencodeConfig == ""
	if configPath == "" && !tempConfig {
		return errors.New(warning)
	}
	if tempConfig && creds.Mode == modeConnectors {
		return errors.New("this machine was enrolled with --connectors-only: it has no proxy for opencode to use")
	}
	var models []gatewayModel
	if tempConfig {
		if models, err = ls.launchModels(ctx, opts.model); err != nil {
			return err
		}
	}

	bin, err := backendopencode.ResolveBin(opts.opencodeBin)
	if err != nil {
		return err
	}
	if err := refuseSetupShim("opencode", bin); err != nil {
		return err
	}
	if got := opencodeVersion(bin); got == "" {
		logf("warning: could not read %s's version (galopin is tested against opencode %s)", bin, packaging.OpencodeVersion())
	} else if want := packaging.OpencodeVersion(); got != want {
		logf("warning: %s is opencode %s; galopin is tested against %s", bin, got, want)
	}

	if err := ls.startProxy(opts); err != nil {
		return err
	}
	defer ls.close()

	// A private TMPDIR, never the supervised one: galopin run empties that on
	// every start, which would pull opencode's libraries from under us.
	// This launch's own directory, removed with it: TMPDIR is a subdirectory
	// (opencode's start empties it), and galopin's permission plugin sits beside
	// it, so a launch never rewrites the supervised one's.
	launchDir, err := launchTempDir(stateDir, "opencode")
	if err != nil {
		return err
	}
	tmp := filepath.Join(launchDir, "tmp")
	if tempConfig {
		// Never ~/.config/opencode and never the machine's state: a private
		// file in this launch's own directory. It holds this launch's proxy
		// secret, not the long-lived one.
		configPath, err = writeLaunchOpencodeConfig(launchDir, ls.shimAddr(), ls.toolSecret, models,
			// Own providers kept on a Vibe or goose machine is about that engine, not opencode.
			pol.OwnProviders() && creds.Engine == "", pol.AllowFreeModels)
		if err != nil {
			removeAllWritable(launchDir)
			return err
		}
	}
	defer removeAllWritable(launchDir)
	ignoreUnpinnedProjectConfig(&pol, configPath, logf)
	live := policy.NewLive(pol.Permission)
	cfg := backendopencode.Config{
		Bin:                 bin,
		ConfigPath:          configPath,
		Env:                 opts.env,
		TmpDir:              tmp,
		StateDir:            launchDir,
		ProjectConfig:       pol.ProjectConfigAllowed(),
		UnpinnedProject:     pol.UnpinnedProject,
		BackgroundSubagents: pol.BackgroundSubagentsAllowed(),
		// Non-nil so the "everything asks" permission floor is part of the
		// environment; opencode then prompts in its own TUI.
		Permissions: live.Layers,
	}
	env, err := backendopencode.LaunchEnv(cfg)
	if err != nil {
		return err
	}
	// enroll's opencode.json holds the long-lived proxy secret as the provider
	// key and the proxy address enroll recorded; the config-content layer
	// (above every file) overrides both with this launch's (a --port other than
	// the recorded one included), without touching the file.
	if env, err = overrideOpencodeProvider(env, ls.shimAddr(), ls.toolSecret); err != nil {
		return err
	}

	conn := ls.startLaunchConnectors(ctx)
	defer conn.close()
	if conn != nil {
		if env, err = addOpencodeMcp(env, conn); err != nil {
			return err
		}
	}

	logf("local opencode, billed to %s; not supervised by Cerea (no Plan/Ask/Auto, no approval model log)", billingLabel(creds))
	logf("opencode asks before each tool call, in this terminal; galopin's own-state protections need galopin to answer and do not apply")
	return runLaunched(ctx, "opencode", bin, backendopencode.LaunchArgs(cfg, opts.args), env)
}

// writeLaunchOpencodeConfig writes the opencode.json a launch uses when the
// machine recorded none (its engine is not opencode, or it was enrolled before
// enroll recorded it): the same content enroll would write (buildOpencodeConfig:
// the pystino provider and the discovered chat models, gateway-only providers
// unless an opencode machine keeps opencode's own, or was paired with free
// models allowed), pointed at this launch's proxy. It lives under dir/config and goes away with
// dir.
func writeLaunchOpencodeConfig(dir, shimAddr, secret string, models []gatewayModel, ownProviders, allowFreeModels bool) (string, error) {
	cfgDir := filepath.Join(dir, "config")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		return "", err
	}
	cfg := buildOpencodeConfig(shimAddr, secret, models, ownProviders, allowFreeModels)
	cfg.Permission = staticPermission()
	path := filepath.Join(cfgDir, opencodeConfigFileName)
	if err := writeOpencodeConfig(path, cfg); err != nil {
		return "", fmt.Errorf("writing the temporary opencode config: %w", err)
	}
	return path, nil
}

// runLaunched runs the tool on the terminal until it exits and returns its exit
// code as an exitError. SIGTERM, SIGHUP and SIGQUIT are forwarded, and SIGINT
// when stdin is not a terminal. A terminal's Ctrl-C and Ctrl-\ already reach
// the tool directly (same foreground process group), so forwarding them as
// well would deliver each twice.
func runLaunched(ctx context.Context, name, bin string, args, env []string) error {
	cmd := exec.Command(bin, args...)
	cmd.Env = env
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("starting %s: %w", name, err)
	}
	sigs := make(chan os.Signal, 4)
	signal.Notify(sigs, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP, syscall.SIGQUIT)
	defer signal.Stop(sigs)
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	fw := &signalForwarder{tty: stdinInteractive(), last: map[os.Signal]time.Time{}}
	for {
		select {
		case sig := <-sigs:
			if fw.should(sig, time.Now()) {
				_ = cmd.Process.Signal(sig)
			}
		case <-ctx.Done():
			// the same SIGTERM/SIGHUP the sigs channel is also getting
			if fw.should(syscall.SIGTERM, time.Now()) {
				_ = cmd.Process.Signal(syscall.SIGTERM)
			}
			ctx = context.Background()
		case err := <-done:
			return exitFromWait(name, err)
		}
	}
}

// signalForwarder decides which signals galopin passes on to the tool.
type signalForwarder struct {
	tty  bool
	last map[os.Signal]time.Time
}

func (f *signalForwarder) should(sig os.Signal, now time.Time) bool {
	if f.tty && (sig == syscall.SIGINT || sig == syscall.SIGQUIT) {
		return false
	}
	// SIGTERM and SIGHUP also arrive through the launch context; one of them
	// is a duplicate of the other.
	key := sig
	if sig == syscall.SIGHUP {
		key = syscall.SIGTERM
	}
	if t, ok := f.last[key]; ok && now.Sub(t) < time.Second {
		return false
	}
	f.last[key] = now
	return true
}

// exitFromWait maps cmd.Wait's result to galopin's own exit: nil for success,
// the child's code otherwise (128+signal when it died of one).
func exitFromWait(name string, err error) error {
	if err == nil {
		return nil
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code := ee.ExitCode()
		if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			code = 128 + int(ws.Signal())
		}
		return exitError{code: code, err: fmt.Errorf("%s exited with status %d", name, code)}
	}
	return err
}

// billingLabel names where the launched opencode's spend goes.
func billingLabel(creds *credentials) string {
	switch {
	case creds.BillToDefault:
		return "your default group"
	case creds.Group != "":
		return creds.Group
	default:
		return "no group (none recorded: 'galopin auth group NAME')"
	}
}

// opencodeVersion is what `bin --version` prints, or "" when it cannot be read.
func opencodeVersion(bin string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--version").Output()
	if err != nil {
		return ""
	}
	// 1.x prints "1.19.3", 2.x "opencode v2.3.0": the bare release number.
	v := strings.TrimSpace(packaging.Plain(out))
	v = strings.TrimPrefix(v, "opencode ")
	return strings.TrimPrefix(v, "v")
}

// ensureProxy makes sure a galopin shim answers on 127.0.0.1:port. A free
// port gets an in-process shim, stopped by the returned func; a port a
// galopin shim already holds (run or serve; recognised by its answer to a
// secret-free challenge, see shimIsOurs) is reused and the func does nothing;
// anything else on the port is an error. Never two shims on one port.
func ensureProxy(creds *credentials, credsPath string, port int, logf func(string, ...any)) (stop func(), reused bool, err error) {
	stop, sh, err := ensureProxyShim(creds, credsPath, port, logf)
	return stop, sh == nil && err == nil, err
}

// ensureProxyShim is ensureProxy returning the in-process shim it started (nil
// when it reused a running one).
func ensureProxyShim(creds *credentials, credsPath string, port int, logf func(string, ...any)) (stop func(), started *shim, err error) {
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	ln, listenErr := net.Listen("tcp", addr)
	if listenErr != nil {
		switch probeShim(addr, creds.ShimSecret) {
		case probeOurs:
			return func() {}, nil, nil
		case probeOlder:
			return nil, nil, fmt.Errorf("the galopin proxy on port %d is an older galopin; restart it to finish the upgrade: 'systemctl --user restart galopin' (if it runs as the service), or stop it and re-run 'galopin run'", port)
		}
		return nil, nil, fmt.Errorf("port %d is in use and is not this machine's galopin proxy (%v); stop what holds it, or pass --port", port, listenErr)
	}
	return serveProxyOn(creds, credsPath, ln, port, logf)
}

// serveProxyOn starts the in-process shim on a listener the caller already
// bound. Taking the listener (rather than a port to bind) means no other
// process can take the port between the free-port check and the serve.
func serveProxyOn(creds *credentials, credsPath string, ln net.Listener, port int, logf func(string, ...any)) (stop func(), started *shim, err error) {
	sh := newShim(creds, credsPath, statusPathFor(credsPath), port)
	_ = sh.refresh()
	sh.mu.Lock()
	state, msg := sh.status.State, sh.status.Message
	sh.mu.Unlock()
	if state == stateExpired {
		_ = ln.Close()
		return nil, nil, fmt.Errorf("the enrolled credential has expired (%s): run 'galopin auth login'", msg)
	}
	go sh.refreshLoop()
	srv := &http.Server{Handler: sh.mux(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			logf("proxy error: %v", err)
		}
	}()
	return func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		_ = srv.Close()
	}, sh, nil
}

// overrideOpencodeProvider sets provider.pystino.options.baseURL and apiKey in
// the OPENCODE_CONFIG_CONTENT layer of env.
func overrideOpencodeProvider(env []string, shimAddr, secret string) ([]string, error) {
	const name = "OPENCODE_CONFIG_CONTENT="
	content := map[string]any{}
	idx := -1
	for i, kv := range env {
		if strings.HasPrefix(kv, name) {
			idx = i
			if err := json.Unmarshal([]byte(strings.TrimPrefix(kv, name)), &content); err != nil {
				return nil, fmt.Errorf("reading opencode's config layer: %w", err)
			}
		}
	}
	content["provider"] = deepSet(content["provider"], "pystino", "options", "apiKey", secret)
	content["provider"] = deepSet(content["provider"], "pystino", "options", "baseURL", "http://"+shimAddr+"/v1")
	body, err := json.Marshal(content)
	if err != nil {
		return nil, err
	}
	if idx < 0 {
		return append(env, name+string(body)), nil
	}
	env[idx] = name + string(body)
	return env, nil
}

// deepSet returns m (a JSON object, or nil) with the value at keys set, adding
// objects on the way and keeping what is already there.
func deepSet(m any, args ...string) any {
	obj, _ := m.(map[string]any)
	if obj == nil {
		obj = map[string]any{}
	}
	if len(args) == 2 {
		obj[args[0]] = args[1]
		return obj
	}
	obj[args[0]] = deepSet(obj[args[0]], args[1:]...)
	return obj
}
