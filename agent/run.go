package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"galopin/internal/procreap"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/decide"
	"galopin/internal/filediff"
	"galopin/internal/fsutil"
	"galopin/internal/link"
	"galopin/internal/policy"
	"galopin/internal/sessions"
	"galopin/internal/terminal"
	"galopin/internal/workspaces"
)

// agentVersion is galopin's own version. The Cerea build sets it to the Cerea
// release it was built from (-ldflags "-X main.agentVersion=X.Y.Z", see
// packaging/build-dist.sh and the Dockerfile); a build without the flag, and
// every galopin from before it existed, reports "0.1.0", which the panel reads
// as older than any release and offers the upgrade for.
var agentVersion = "0.1.0"

const runUsage = `galopin run — supervise opencode and dial out to Cerea.

Usage:
  galopin run [--cerea URL] [options]

  --cerea URL         Cerea origin to dial (default: the origin recorded at
                      enroll time, if any — see 'enroll --cerea').
  --creds PATH        Credential file (default <config-dir>/galopin/
                      credentials.json).
  --state-dir PATH    Directory for this run's own state: policy.json,
                      the workspace registry, the machine id, the opencode
                      mode/model overlay (default: beside --creds).
  --mcp-config PATH   Read the local MCP servers from this file instead of
                      <state-dir>/mcp.json (default also from $GALOPIN_MCP_CONFIG;
                      the flag wins). ~ and a path relative to the current
                      directory work; it must exist. A Claude Desktop or
                      Claude Code config (mcpServers) can be used in place.
  --no-shim           Don't start the local shim; --opencode-config must
                      already point opencode at a reachable provider (used
                      by tests, e.g. a mock LLM).
  --backend NAME      Which backend to run: "opencode" (default), "vibe"
                      (Mistral Vibe with galopin's own home; what a machine
                      enrolled with --engine vibe runs by itself), "goose"
                      (goose with galopin's own config; what a machine enrolled
                      with --engine goose runs by itself), "acp" (any ACP
                      agent — PROTOCOL.md §2).
  --mcp-trace         Log every connector frame (method and size only) and every
                      mcp.* request with its outcome and duration. The same as
                      GALOPIN_MCP_TRACE=1 in the environment.
  --connectors-only   Run no coding agent: only this machine's MCP servers
                      (mcp.json, beside the credentials) are offered to the
                      chat. A machine enrolled with 'enroll --connectors-only'
                      does this with a plain 'galopin run'; on an agent machine
                      the flag applies to this run only. Conflicts with
                      --backend and --acp-command.
  --opencode-bin PATH   opencode binary (default "opencode", resolved on PATH).
  --opencode-config PATH  Exported as OPENCODE_CONFIG for the spawned
                      opencode (default: the opencode.json path enroll
                      recorded in the credential file; a machine enrolled
                      before that was recorded gets a warning and opencode's
                      own config discovery).
  --acp-command CMD   Command line for the ACP agent, only used with
                      --backend acp (default "opencode acp").
  --machine-name NAME   Display name for this machine (default: hostname).
  --port PORT         Override the shim's port (only meaningful without
                      --no-shim; default: the port enroll recorded).
  --no-refresh-models   Don't re-discover the gateway's models at start
                      (default: refreshed best-effort, 10s at most, into the
                      opencode.json enroll wrote; a failure only warns).

Environment:
  GALOPIN_PAIR_CODE   The one-time code from the command under "Pair a computer"
                      (default: the one enroll kept). A coding-agent computer
                      that sends it needs no confirmation. galopin removes it from
                      its own environment at once, so the programs it starts do
                      not inherit it.
`

type runOptions struct {
	// agents, when set, is the host still looking for a first agent: a run that
	// serves connectors meanwhile answers agents.list from it.
	agents         *agentHost
	cerea          string
	credsPath      string
	stateDir       string
	mcpConfig      string
	mcpTrace       bool
	noShim         bool
	backendKind    string
	connectorsOnly bool
	// discover: look for the other coding agents of the computer too. Off when
	// the command line named what to run.
	discover bool
	// agentUnavailable is set when the agent backend would not start: run then serves the
	// connectors (and the browser) anyway and says so in its hello.
	agentUnavailable string
	opencodeBin      string
	opencodeConfig   string
	// userSetup runs opencode on the user's own setup, with offerConfig's
	// gateway provider offered beside theirs.
	userSetup   bool
	offerConfig string
	// issuedConfig is the opencode.json enroll wrote for this pairing, "" when none.
	issuedConfig    string
	acpCommand      string
	machineName     string
	port            int
	noRefreshModels bool
	// pairCode is GALOPIN_PAIR_CODE, taken out of the environment (pair_code.go).
	pairCode string
}

func runRun(args []string) error {
	// First, before anything can start a child process.
	opts := runOptions{pairCode: takePairCode()}
	fs := flagSetWithHelp("run", runUsage)
	fs.StringVar(&opts.cerea, "cerea", "", "")
	fs.StringVar(&opts.credsPath, "creds", "", "")
	fs.StringVar(&opts.stateDir, "state-dir", "", "")
	fs.StringVar(&opts.mcpConfig, "mcp-config", "", "")
	fs.BoolVar(&opts.mcpTrace, "mcp-trace", false, "")
	fs.BoolVar(&opts.noShim, "no-shim", false, "")
	fs.StringVar(&opts.backendKind, "backend", "", "")
	fs.BoolVar(&opts.connectorsOnly, "connectors-only", false, "")
	fs.StringVar(&opts.opencodeBin, "opencode-bin", "opencode", "")
	fs.StringVar(&opts.opencodeConfig, "opencode-config", "", "")
	fs.StringVar(&opts.acpCommand, "acp-command", "opencode acp", "")
	fs.StringVar(&opts.machineName, "machine-name", "", "")
	fs.IntVar(&opts.port, "port", 0, "")
	fs.BoolVar(&opts.noRefreshModels, "no-refresh-models", false, "")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected arguments: %s", strings.Join(fs.Args(), " "))
	}

	switch opts.backendKind {
	case "", "opencode", "acp", backendGoose, backendVibe:
	default:
		return fmt.Errorf("unknown --backend %q (want \"opencode\", \"goose\", \"vibe\" or \"acp\"; --connectors-only runs no backend)", opts.backendKind)
	}
	if opts.connectorsOnly {
		conflict := opts.backendKind != ""
		fs.Visit(func(f *flag.Flag) { conflict = conflict || f.Name == "acp-command" })
		if conflict {
			return fmt.Errorf("--connectors-only runs no coding agent: it conflicts with --backend and --acp-command")
		}
	}

	opts.discover = looksForAgents(fs, &opts)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	defer stop()
	return runAgent(ctx, &opts)
}

// looksForAgents: a command line that names what to run gets that and nothing
// else.
func looksForAgents(fs *flag.FlagSet, opts *runOptions) bool {
	named := opts.noShim || opts.backendKind != "" || opts.connectorsOnly
	fs.Visit(func(f *flag.Flag) {
		named = named || f.Name == "acp-command" || f.Name == "opencode-bin"
	})
	return !named
}

// absoluteRunPaths makes --creds and --state-dir absolute, as the checks on what the
// agent may reach compare absolute paths (ownPaths, machineProtected). "" stays "".
func absoluteRunPaths(creds, stateDir string) (string, string, error) {
	creds, err := filepath.Abs(creds)
	if err != nil || stateDir == "" {
		return creds, "", err
	}
	stateDir, err = filepath.Abs(stateDir)
	return creds, stateDir, err
}

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "galopin: "+format+"\n", args...)
}

func runAgent(ctx context.Context, opts *runOptions) error {
	if !migrationDisabled(opts.credsPath, opts.stateDir) {
		if err := migrateLegacyState(); err != nil {
			return err
		}
	}
	credsPath := opts.credsPath
	if credsPath == "" {
		path, err := defaultCredsPath()
		if err != nil {
			return err
		}
		if opts.stateDir == "" {
			if err := refuseBesideApp(path); err != nil {
				return err
			}
		}
		credsPath = path
	}
	credsPath, stateDirFlag, err := absoluteRunPaths(credsPath, opts.stateDir)
	if err != nil {
		return err
	}
	// A machine revoked earlier also had its tokens cleared from the
	// credential file (revokeRefreshToken), which loadCredentials refuses:
	// say "revoked", not "bad credential file".
	if revokedAt(stateDirFlag, credsPath) {
		fmt.Fprint(os.Stderr, revokedHelp)
		return nil
	}
	if err := requirePaired(credsPath); err != nil {
		return err
	}
	// One galopin per pairing: a second one would rotate the refresh token
	// against this one and hammer the sign-in server with the fallout.
	unlockInstance, err := lockInstanceFor(credsPath, "", instanceLockGrace)
	if err != nil {
		return err
	}
	defer unlockInstance()
	creds, err := loadCredentials(credsPath)
	if err != nil {
		return err
	}

	// A copy: runAgent is also called by tests with a shared options value.
	runOpts := *opts
	opts = &runOpts
	opts.stateDir = stateDirFlag
	opts.backendKind = resolveBackendKind(opts.backendKind, opts.connectorsOnly, creds)
	opts.credsPath = credsPath
	opts.issuedConfig = creds.OpencodeConfig
	if opts.backendKind == "" || opts.backendKind == "opencode" {
		var warning string
		opts.opencodeConfig, warning = resolveOpencodeConfig(opts.opencodeConfig, creds)
		if warning != "" {
			logf("warning: %s", warning)
		}
	}

	if opts.mcpTrace {
		os.Setenv("GALOPIN_MCP_TRACE", "1")
	}
	stateDir := resolveStateDir(opts.stateDir, credsPath)
	if n := procreap.Init(stateDir); len(n) > 0 {
		logf("stopped %d child process group(s) left by a previous galopin", len(n))
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return fmt.Errorf("creating state dir: %w", err)
	}
	mcpPath, mcpExplicit, err := resolveMcpConfig(opts.mcpConfig, os.Getenv, stateDir)
	if err != nil {
		return err
	}
	if mcpExplicit {
		logf("connectors: using %s", mcpPath)
	}

	cereaOrigin := opts.cerea
	if cereaOrigin == "" {
		cereaOrigin = creds.CereaOrigin
	}
	if cereaOrigin == "" {
		return fmt.Errorf("no Cerea origin: pass --cerea, or re-run 'galopin enroll --cerea <origin>'")
	}
	cereaOrigin = strings.TrimSuffix(cereaOrigin, "/")

	pol, err := loadMachinePolicy(stateDir, creds)
	if err != nil {
		return err
	}

	machineID, err := loadOrMintMachineID(filepath.Join(stateDir, machineIDFileName))
	if err != nil {
		return err
	}
	// A service manager that cannot filter on exit codes (launchd) restarts
	// once after the revoked exit; this start then sees the same machine id
	// marked revoked and stops cleanly instead of looping against 4403.
	if revokedMarkerMatches(stateDir, machineID) {
		fmt.Fprint(os.Stderr, revokedHelp)
		return nil
	}

	machineName := opts.machineName
	if machineName == "" {
		if h, err := os.Hostname(); err == nil {
			machineName = h
		} else {
			machineName = "unknown"
		}
	}

	// The shim is always built: it is the single in-process credential
	// source (R7) both its own HTTP proxy and the link's WSS auth draw
	// from, whether or not the proxy itself is listening.
	shimPort := opts.port
	if shimPort == 0 {
		shimPort = creds.ShimPort
	}
	if shimPort == 0 {
		shimPort = defaultShimPort
	}
	sh := newShim(creds, credsPath, statusPathFor(credsPath), shimPort)
	_ = sh.refresh()
	go sh.refreshLoop()

	var shimServer *http.Server
	if !opts.noShim && opts.backendKind != backendNone {
		if creds.Gateway == "" {
			return fmt.Errorf("creds file has no gateway: re-run 'galopin enroll' (the shim has nothing to forward to)")
		}
		mux := sh.mux()
		addr := fmt.Sprintf("127.0.0.1:%d", shimPort)
		shimServer = &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
		go func() {
			if err := shimServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				logf("shim server error: %v (if another galopin process holds the port, Claude Code's session titles and page summaries fail)", err)
			}
		}()
		logf("shim listening on http://%s", addr)
	}

	// The engine of the pairing, "" for a connectors-only machine or a custom
	// ACP agent. In a container (Docker computers, cloud environments) it stays
	// the only one.
	paired := ""
	switch opts.backendKind {
	case "", "opencode":
		paired = engineOpencode
	case backendGoose, backendVibe:
		paired = opts.backendKind
	}
	discover := opts.discover && paired != "" && !inContainerForAgents()

	// A model added to the gateway since enroll shows up without a re-enroll:
	// refreshed before the agent starts, because it reads its config once.
	// (With discovery each agent is refreshed as it is started.)
	if !discover {
		// A copy: the shim's refresh loop owns creds from here on.
		refreshAtStart(ctx, paired, opts, *creds, credsPath, pol, sh)
		keepVibeOwnModels(ctx, paired, opts, *creds, credsPath, pol, sh)
	}

	if opts.backendKind == backendNone {
		return runConnectorsOnly(ctx, opts, creds, credsPath, stateDir, mcpPath, cereaOrigin, machineID, machineName, sh, pol)
	}

	// The permission policy as the running agent holds it: loaded from
	// policy.json now, and only ever tightened afterwards (permissions.go).
	for _, n := range pol.Permission.Notices {
		logf("policy: warning: %s", n)
	}
	if opts.backendKind == "" || opts.backendKind == "opencode" {
		ignoreUnpinnedProjectConfig(&pol, opts.opencodeConfig, logf)
	}
	live := policy.NewLive(pol.Permission)
	// Watched from here, so that a deny added while an agent is waited for holds
	// when one is found. built is the machine, once there is one to tell.
	var (
		built     atomic.Pointer[machine]
		tightened atomic.Bool
	)
	applyTightening := func() {
		if mc := built.Load(); mc != nil && tightened.Swap(false) {
			mc.policyTightened(ctx, policy.Change{Tightened: true})
		}
	}
	go watchPolicy(ctx, filepath.Join(stateDir, policyFileName), live, policyPollEvery, func(ch policy.Change) {
		logf("permissions: policy tightened (local deny or safe dirs: %v)", ch.Tightened)
		if ch.Tightened {
			tightened.Store(true)
			applyTightening()
		}
	})
	// Its own context: a start under way is given up when the link ends.
	agentCtx, cancelAgents := context.WithCancel(ctx)
	defer cancelAgents()
	agents := newAgentHost(stateDir, paired)
	agents.discovering = discover
	if discover {
		agents.ownAllowed, agents.ownKnown = pol.OwnProviders, pol.Cerea.Known
		agents.outside = pol.OutsideModelsAllowed
	}
	agents.skill = func(engine string, b runningBackend) bool {
		return delegationSkillFor(engine, credsPath, pol.AgentToolsAllowed() && b.Capabilities().AgentTools)
	}
	var back runningBackend
	if discover {
		if err := pinProfileEngines(stateDir, paired); err != nil {
			logf("warning: the delegate profiles were left as they are: %v", err)
		}
		starter := &agentStarter{opts: *opts, creds: *creds, credsPath: credsPath, stateDir: stateDir, pol: pol, live: live, sh: sh, paired: paired}
		agents.start, agents.models = starter.start, starter.refreshModels
		// An agent that has to be downloaded first does not hold the computer
		// offline: it is started once the link is up.
		agents.later = func(engine string) bool { return engine == engineClaude && claudeStartsLater(agentCtx) }
		if back = agents.bootNow(agentCtx); back == nil {
			// Connectors and the browser are served meanwhile, and the agents
			// looked for, so one installed later is picked up as it stands.
			waiting := *opts
			waiting.agents = agents
			waiting.agentUnavailable = "no coding agent on this computer could be started: galopin keeps looking, and the log there says why"
			logf("warning: %s", waiting.agentUnavailable)
			wctx, found := context.WithCancel(ctx)
			first := make(chan runningBackend, 1)
			go func() {
				b := agents.waitFirst(wctx, agentCtx)
				first <- b
				if b != nil {
					found()
				}
			}()
			werr := runConnectorsOnly(wctx, &waiting, creds, credsPath, stateDir, mcpPath, cereaOrigin, machineID, machineName, sh, pol)
			found()
			if back = <-first; back == nil || werr != nil || ctx.Err() != nil {
				cancelAgents()
				agents.stop()
				return werr
			}
		}
	} else if back, err = startBackend(agentCtx, opts, stateDir, pol, live, logf); err == nil {
		agents.pairedOnly(func(ctx context.Context) (runningBackend, error) {
			refreshAtStart(ctx, paired, opts, *creds, credsPath, pol, sh)
			return startBackend(ctx, opts, stateDir, pol, live, logf)
		})
		agents.adopt(paired, back)
		agents.models = (&agentStarter{opts: *opts, creds: *creds, credsPath: credsPath, stateDir: stateDir, pol: pol, sh: sh, paired: paired}).refreshModels
		logf("%s started (backend %s %s)", opts.backendKind, back.ID(), back.Version())
	}
	if err != nil {
		// A missing or broken agent must not take the connectors and the browser down with it:
		// serve them, say so, and let Cerea see a machine with no agent backend.
		warning := "agent sessions unavailable: " + err.Error() + ". Install opencode (https://opencode.ai/install) or run 'galopin run --connectors-only' to silence this"
		logf("warning: %s", warning)
		opts.agentUnavailable = warning
		cancelAgents()
		agents.stop()
		if paired != "" && !discover {
			agents.fail(paired)
			opts.agents = agents
		}
		return runConnectorsOnly(ctx, opts, creds, credsPath, stateDir, mcpPath, cereaOrigin, machineID, machineName, sh, pol)
	}

	mat := sessions.New(back, pol)
	mat.UseLive(live)
	sh.setSessionTag(sessionTagFunc(mat))
	if err := mat.Start(ctx); err != nil {
		return fmt.Errorf("subscribing to %s: %w", back.ID(), err)
	}

	reg, err := workspaces.Load(filepath.Join(stateDir, "workspaces.json"))
	if err != nil {
		return err
	}

	mc := newMachine(reg, back, mat, pol)
	mc.agents, mc.ctx = agents, agentCtx
	mc.installAgentTools() // again: with discovery, for the agents still to come
	mc.wireUsage = func(b backend.Backend) {
		if ab, ok := b.(*backendacp.Backend); ok && agents.engineOf(b) == engineGoose {
			sh.setUsageSink(gooseUsageSink(ab, gooseProviderPath(filepath.Join(gooseRootFor(credsPath), "config"))))
		}
	}
	mc.wireUsage(back)
	sh.setSessionModel(mc.sessionModelOf)
	mc.gateway = sh
	mc.upgradeSelf = selfUpgrade(credsPath)
	mc.credsPath = credsPath
	mc.policyPath = filepath.Join(stateDir, policyFileName)
	home, _ := os.UserHomeDir()
	mc.protected = machineProtected(home, stateDir, credsPath, creds.OpencodeConfig, mcpPath)
	mc.ownPaths = append(ownPaths(stateDir, credsPath, mcpPath), issuedSecretFiles(creds)...)
	auditLog, err := newAuditLogger(stateDir)
	if err != nil {
		return err
	}
	defer auditLog.Close()
	mc.AttachAudit(auditLog)
	mc.AttachTransfer(cereaOrigin, machineID, nil)
	mc.AttachReportState(stateDir)
	mc.AttachActivity(stateDir)
	if err := mc.AttachBrowserStage(stateDir); err != nil {
		logf("browser staging is off: %v", err)
	}
	mc.auditDroppedExceptions(back)
	// The machine's local MCP connectors (mcp.json, PROTOCOL.md §10): served
	// whenever the file exists, whatever the backend.
	connectors := mc.startConnectors(stateDir, mcpPath)
	defer connectors.Shutdown()
	go connectors.Watch(ctx)
	go mc.sharedFiles.RunUndoSweeper(ctx)
	mcpSrv, err := mc.startMCP()
	if err != nil {
		return err
	}
	if mcpSrv != nil {
		defer mcpSrv.Close()
	}
	mc.mcpSrv = mcpSrv
	startLocalAgentEndpoint(ctx, stateDir, &localAgentSource{hub: connectors, calls: func() machineCaller {
		if mc.lnk == nil {
			return nil
		}
		return mc.lnk
	}})
	// Model pins outside Pystino in opencode's global config (modelpins.go):
	// logged, audited and filed in status.json at every start (and carried
	// on every hello by buildHello). The files are the user's, never edited.
	reportModelPins(scanModelPins(pol), auditLog, sh)
	mc.trackBackend(ctx, back)
	built.Store(mc)
	applyTightening()

	// An ask raised while galopin was down is still pending in the agent: decide
	// it now like a live one (ADR 0097: fail safe, then answer on start).
	mc.answerPending(ctx)

	pair := newPairCodeSender(credsPath, opts.pairCode)
	lnk := link.New(link.Config{
		CereaOrigin: cereaOrigin,
		MachineID:   machineID,
		MachineName: machineName,
		Cred:        sh,
		Hello: func() link.Hello {
			h := mc.hello(effectiveUpgradePolicy(pol, mc.policyPath))
			h.PairingCode = pair.code
			return h
		},
		OnWelcome:   pair.welcomed,
		OnOwnModels: func(word *bool) { mc.ownModelsWord(agentCtx, word) },
		Handler:     mc,
		Binary:      mc,
		Mcp:         mc,
		Logf:        func(format string, args ...any) { logf(format, args...) },
	})
	mc.AttachLink(lnk)
	go watchRemoteUpgrade(ctx, mc.policyPath, pol, policyPollEvery, func() {
		logf("remote upgrade turned off in policy.json: reconnecting so Cerea learns of it")
		lnk.Reconnect()
	})
	sh.onExpired = func(message string) {
		_ = lnk.PublishCredentialState("expired", message)
	}
	mc.terminals.StartReaper(ctx, time.Minute)

	// The forwarder gets its own context: the link can end on its own (a
	// revoke), and then nothing cancels the process-wide ctx, so a forwarder
	// on ctx kept run waiting in <-eventsDone forever instead of exiting 78.
	forwardCtx, stopForwarding := context.WithCancel(ctx)
	defer stopForwarding()
	eventsDone := startForwarding(forwardCtx, func(c context.Context) { forwardEvents(c, mat, lnk, mc.observeEvent) })

	var others *sync.WaitGroup
	agents.changed = func() { mc.agentsChanged(agentCtx) }
	agents.attach, agents.busy, agents.retire = mc.attach, mc.agentBusy, mc.retireAgent
	go agents.watch(agentCtx)
	if discover {
		others = agents.startRest(agentCtx)
	}
	if mc.agentTools != nil {
		go func() {
			if others != nil {
				others.Wait() // a delegate may be another agent's
			}
			mc.agentTools.recover(ctx) // reports a delegate finished while galopin was down
		}()
	}

	linkErr := make(chan error, 1)
	go func() { linkErr <- lnk.Run(ctx) }()

	revoked, runErr := waitForLink(ctx, linkErr, stateDir, machineID)

	// Every terminal is closed here on every way out of run — a normal
	// shutdown and a 4403 revoke alike (PROTOCOL.md §9.3): SIGHUP to each
	// process group, SIGKILL 5s later if it hasn't gone, and this blocks
	// (bounded) until every one of them has actually exited, so a caller
	// that waits for run to return knows the process groups are gone too.
	mc.watcher.DropAll()
	mc.turns().Close() // the turn snapshots' temporary indexes
	mc.terminals.CloseAll(false)
	closeCtx, cancelClose := context.WithTimeout(context.Background(), 6*time.Second)
	_ = mc.terminals.WaitAllClosed(closeCtx)
	cancelClose()

	_ = lnk.Close()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if shimServer != nil {
		_ = shimServer.Shutdown(shutdownCtx)
	}
	cancelAgents()
	agents.stop()
	// After the shim is down, so no refresh can rotate the token under us.
	if revoked {
		revokeCtx, cancelRevoke := context.WithTimeout(context.Background(), 15*time.Second)
		if err := revokeRefreshToken(revokeCtx, credsPath); err != nil {
			logf("could not revoke this machine's refresh token at the IdP: %v", err)
		} else {
			logf("revoked this machine's refresh token at the IdP")
		}
		cancelRevoke()
	}
	stopForwarding()
	<-eventsDone
	return runErr
}

// startForwarding runs forward on its own goroutine and returns a channel
// closed when it returns. forward must return once c is cancelled; the
// caller cancels c on every way out of run, which is what lets run end.
func startForwarding(c context.Context, forward func(context.Context)) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		forward(c)
	}()
	return done
}

// runningBackend is backend.Backend plus the lifecycle methods every
// concrete backend implementation (opencode, acp) provides — Start/Stop
// live outside the interface because Subscribe's caller (sessions.New)
// only ever needs the former; run.go is the one place that needs both.
type runningBackend interface {
	backend.Backend
	Stop() error
}

// machineProtected is what no session on this computer may reach: galopin's state and
// engine folders, and the two files of this pairing that can lie outside them, the
// credentials (--creds) and the opencode.json enroll wrote (--output). Those two are
// listed as files, so what lies beside them stays open.
func machineProtected(home, stateDir, credsPath, issuedConfig string, extra ...string) decide.Protected {
	own := []string{gooseRootFor(credsPath), vibeHomeFor(credsPath), claudeHomeFor(credsPath), credsPath, issuedConfig, agentOpencodeConfigFor(credsPath)}
	return decide.NewProtected(home, stateDir, append(own, extra...)...)
}

// startBackend builds and starts whichever concrete backend --backend
// selects (PROTOCOL.md §2: opencode is the default, richer implementation;
// acp is the generic adapter any ACP agent can be plugged in behind).
func startBackend(ctx context.Context, opts *runOptions, stateDir string, pol policy.Policy, live *policy.Live, logf func(string, ...any)) (runningBackend, error) {
	home, _ := os.UserHomeDir()
	protect := diffProtect(machineProtected(home, stateDir, opts.credsPath, opts.issuedConfig))
	switch opts.backendKind {
	case "", "opencode":
		// galopin's own agent-coordination tools are installed unless the
		// machine's policy opts out; denied leaves OPENCODE_CONFIG_DIR alone.
		toolsDir := agentToolsDir(pol, stateDir)
		db := opencodeDB(stateDir)
		ocBackend := backendopencode.New(backendopencode.Config{
			Bin:         opts.opencodeBin,
			DB:          db,
			ConfigPath:  opts.opencodeConfig,
			OverlayPath: filepath.Join(stateDir, "opencode-overlay.json"),
			// opencode's own temp dir, emptied on every (re)start: its binary
			// extracts native libraries there each start and never cleans up.
			// Outside the state directory: every shell the agent starts
			// inherits it (opencodetmp.go).
			TmpDir:   opencodeTmpDir(stateDir),
			StateDir: stateDir,
			// A project's own opencode config loads, except where the policy keeps it off.
			ProjectConfig:   pol.ProjectConfigAllowed(),
			UnpinnedProject: pol.UnpinnedProject,
			UserSetup:       opts.userSetup,
			OfferConfig:     opts.offerConfig,
			// paired with opencode's own providers, and Cerea turned them off
			ForceGateway: pol.Cerea.Off() && (pol.OwnPaired() || pol.AllowFreeModels),
			// Background subagents need the experimental env flag, only when
			// the machine allows background subagents (enroll's default; --no-background-subagents turns it off).
			BackgroundSubagents: pol.BackgroundSubagentsAllowed(),
			// galopin's own agent-coordination tools (session_list/spawn/send).
			ToolsDir: toolsDir,
			// The machine's own rules and ceiling, read live: every session's
			// rules and the agent-level floor are built from them.
			Permissions: live.Layers,
			Protect:     protect,
			Logf:        func(format string, args ...any) { logf(format, args...) },
		})
		if err := ocBackend.Start(ctx); err != nil {
			_ = ocBackend.Stop() // it goes on retrying otherwise
			return nil, fmt.Errorf("starting opencode: %w", err)
		}
		return ocBackend, nil
	case backendGoose:
		return startGooseBackend(ctx, opts, opts.credsPath, stateDir, pol, protect, logf)
	case backendVibe:
		return startVibeBackend(ctx, opts, opts.credsPath, stateDir, pol, protect, logf)
	case "acp":
		cmd := strings.Fields(opts.acpCommand)
		if len(cmd) == 0 {
			return nil, fmt.Errorf("--acp-command must not be empty")
		}
		acpBackend := backendacp.New(backendacp.Config{
			PlanPath: filepath.Join(stateDir, planSessionsFile),
			Command:  cmd,
			// galopin's coordination tools, offered over MCP when the agent can
			// use an HTTP MCP server (PROTOCOL.md §6).
			Tools:   pol.AgentToolsAllowed(),
			Protect: protect,
			Logf:    func(format string, args ...any) { logf(format, args...) },
		})
		if err := acpBackend.Start(ctx); err != nil {
			_ = acpBackend.Stop()
			return nil, fmt.Errorf("starting acp agent %q: %w", opts.acpCommand, err)
		}
		return acpBackend, nil
	default:
		return nil, fmt.Errorf("unknown --backend %q (want \"opencode\" or \"acp\")", opts.backendKind)
	}
}

// forwardEvents drains the materializer's live event stream onto the link,
// for as long as ctx lives. Best effort by design (link.PublishEvent
// itself is best effort — see its doc): a client's session.sync is the
// actual gap-recovery path, not this goroutine keeping up.
func forwardEvents(ctx context.Context, mat *sessions.Materializer, lnk *link.Link, observe ...func(sessions.Envelope)) {
	for {
		select {
		case <-ctx.Done():
			return
		case env, ok := <-mat.Events():
			if !ok {
				return
			}
			for _, o := range observe {
				o(env)
			}
			raw, err := json.Marshal(eventToWire(env.Event))
			if err != nil {
				continue
			}
			_ = lnk.PublishEvent(env.SessionID, env.Epoch, env.Seq, env.RootSessionID, raw)
		}
	}
}

// The hello's policy words for files. A computer that runs coding agents always
// reports read and allowed (there is no setting; an older Cerea requires these
// exact words); a connectors-only one offers no agent folders and reports off
// and denied.
const (
	filesRead        = "read"
	filesOff         = "off"
	fileWriteAllowed = "allowed"
	fileWriteDenied  = "denied"
)

// buildHello assembles the hello frame's payload from live backend and
// policy state (PROTOCOL.md §5).
func buildHello(back backend.Backend, pol policy.Policy) link.Hello {
	caps := back.Capabilities()
	h := buildHelloBase(pol)
	h.Backends = []link.BackendInfo{backendInfo(back)}
	h.Machine = link.MachineInfo{Mode: "agent", Capabilities: map[string]bool{
		// agents: the agents.* ops, and profiles that name their agent.
		"agents": true,
		// agentSetup: agents.setSetup and agents.tools.
		"agentSetup": true,
		// modelRefresh: backend.models takes refresh.
		"modelRefresh":  true,
		"openElsewhere": true,
		// fileWrite: this build implements files.write.
		"files": true, "fileSearch": true, "fileWatch": true, "fileWrite": true, "git": true, "fileUpload": true, "fileDownload": true, "fileDelete": true, "fileTransfer": true, "folderDownload": true, "browserStage": true, "terminal": terminal.Supported,
		// Delegate profiles (PROTOCOL.md §6): the profiles.list/set ops, with
		// the agent tools they are for.
		"delegateProfiles": caps.AgentTools && pol.AgentToolsAllowed(),
		// Relayed coordination (ADR 0121, PROTOCOL.md §6): this build sends
		// coord.* machine calls and answers the coord.* requests. Whether the
		// owner allows it is the policy's relayedCoordination, reported apart.
		"relayedCoordination": caps.AgentTools,
		// The rule's reply to a relayed call's card, and the envelope that says the
		// user or their permissions allowed the message (PROTOCOL.md §11).
		"relayedByRule": caps.AgentTools,
		// Local MCP connectors (§10.2, §10.8): always true, since the built-in cerea-files
		// can appear at any time and Cerea lists connectors only for machines that say so.
		"mcp": true,
		// cerea-files' write_file saves any file, as base64 (§10.8): Cerea sends a binary
		// file only where this is true.
		"sharedFileSave": true,
		// session.changes (PROTOCOL.md §6): what the agent changed in a turn.
		"sessionChanges": true,
		// Secret rules (PROTOCOL.md §6, C175): this build reads the word "rules" for
		// the outside class of an Auto map. An older galopin reads any unknown word
		// as "ask", so Cerea sends "rules" only where this is true.
		"secretRules": true,
		// A `rule` reply to an outside-access card that Secret rules would have run
		// (PROTOCOL.md §6): Cerea sends one when there is no approval model, or
		// it did not answer, only where this is true.
		"outsideByRule": true,
		// Run tools (PROTOCOL.md §5, ADR 0166): this build calls a session's Cerea
		// connectors on the run's MCP endpoint with a tools.token bearer.
		"runTools": true,
	}}
	return h
}

// backendInfo is one agent's row of hello.backends.
func backendInfo(back backend.Backend) link.BackendInfo {
	caps := back.Capabilities()
	return link.BackendInfo{
		ID:      back.ID(),
		Version: back.Version(),
		Capabilities: map[string]bool{
			"diff": caps.Diff, "children": caps.Children, "usage": caps.Usage,
			"compact": caps.Compact, "images": caps.Images, "files": caps.Files,
			"worktrees": caps.Worktrees, "unrevert": caps.Unrevert, "fork": caps.Fork,
			"questions": caps.Questions, "revert": caps.Revert, "revertFiles": caps.RevertFiles, "revertPreview": caps.RevertPreview,
			"efforts": caps.Efforts, "commands": caps.Commands, "toolImages": caps.ToolImages,
			"agentTools": caps.AgentTools, "steer": caps.Steer, "queue": caps.Queue,
			"permissions": caps.Permissions, "coordinationGrant": caps.CoordinationGrant,
			"plan":          !caps.NoPlan,
			"scheduleTools": caps.ScheduleTools, "scheduleAgain": caps.ScheduleAgain, "showUser": caps.ShowUser, "gatewayTools": caps.GatewayTools, "historyPaging": caps.HistoryPaging,
		},
	}
}

// buildHelloBase is the part of the hello both kinds of machine send: who
// this galopin is, and the policy.
func buildHelloBase(pol policy.Policy) link.Hello {
	hostname, _ := os.Hostname()
	// A nil slice marshals to null, and Cerea validates the hello strictly:
	// PROTOCOL.md types workspaceRoots as an array, so an unconfigured
	// policy must say [] or the hello is dropped and the link never pairs.
	roots := pol.WorkspaceRoots
	if roots == nil {
		roots = []string{}
	}
	return link.Hello{
		Agent: link.AgentInfo{
			Version:   agentVersion,
			OS:        runtime.GOOS,
			Arch:      runtime.GOARCH,
			Hostname:  hostname,
			Container: inContainer(),
			RunMode:   currentRunMode(),
			Upgrade:   upgradeCapability(pol),
		},
		Policy: link.PolicyInfo{
			AutoAccept:          autoAcceptRetired,
			Permission:          permissionInfo(pol),
			WorkspaceRoots:      roots,
			AllowFreeModels:     pol.OutsideModelsAllowed(),             // own providers count too
			OwnModelsPaired:     pol.OwnPaired() || pol.AllowFreeModels, // the older option keeps them too
			Files:               filesRead,
			FileDeny:            orEmptyStrings(pol.EffectiveFileDeny()),
			FileWrite:           fileWriteAllowed,
			Terminal:            terminalPolicyWord(pol),
			MaxTerminals:        pol.EffectiveMaxTerminals(),
			CommandShell:        commandShellPolicyWord(pol),
			AgentTools:          agentToolsPolicyWord(pol),
			RelayedCoordination: relayedCoordinationPolicyWord(pol),
			ProjectConfig:       projectConfigPolicyWord(pol),
			BackgroundSubagents: backgroundSubagentsPolicyWord(pol),
			Warnings:            modelPinWarnings(pol),
		},
	}
}

// modelPinWarnings is hello's machine status for opencode global config
// pinning a model outside Pystino (modelpins.go): rescanned for every hello,
// so a pin edited mid-run shows up on the next dial without a restart. The
// startup report (reportModelPins, below) is what logs and audits them; this
// stays silent.
func modelPinWarnings(pol policy.Policy) []string {
	var out []string
	for _, p := range scanModelPins(pol) {
		out = append(out, p.Warning())
	}
	return out
}

// revokedAt reports whether the state dir run would use (stateDir, or the
// credential file's own directory) holds a revoked marker for its current
// machine id. It never mints an id.
func revokedAt(stateDir, credsPath string) bool {
	stateDir = resolveStateDir(stateDir, credsPath)
	body, err := fsutil.ReadFileOrEmpty(filepath.Join(stateDir, machineIDFileName))
	if err != nil || body == nil {
		return false
	}
	id := strings.TrimSpace(string(body))
	return id != "" && revokedMarkerMatches(stateDir, id)
}

// loadOrMintMachineID reads a persisted machine id, or mints and saves one
// (PROTOCOL.md §3: "generated once, persisted in the agent state dir; a
// re-enroll mints a new one" — here, deleting this file is what stands in
// for that until enroll itself grows a --state-dir to write it into).
func loadOrMintMachineID(path string) (string, error) {
	body, err := fsutil.ReadFileOrEmpty(path)
	if err != nil {
		return "", err
	}
	if body != nil {
		if id := strings.TrimSpace(string(body)); id != "" {
			return id, nil
		}
	}
	id, err := randomHex(16)
	if err != nil {
		return "", fmt.Errorf("minting machine id: %w", err)
	}
	if err := fsutil.WriteFileAtomic(path, []byte(id+"\n"), 0o600); err != nil {
		return "", err
	}
	return id, nil
}

const (
	machineIDFileName     = "machine-id"
	revokedMarkerFileName = "revoked"
	// exitRevoked is EX_CONFIG: this machine's identity is no longer valid and
	// no restart can fix it. The systemd unit lists it in
	// RestartPreventExitStatus, so it is not restart-looped.
	exitRevoked = 78
)

const revokedHelp = `
This machine was revoked in the chat's /code panel, so its machine id is refused
for good. To connect it again, re-enroll (which mints a new machine id):

  galopin enroll ... --cerea <chat origin>   # same flags as before
  galopin run

or delete the machine id file (it lives next to the credentials, as "machine-id")
and start 'run' again; the machine then shows up as a new device (a coding-agent machine waits for your Confirm; a
connectors-only one is paired by itself).

Not revoked, just an expired credential? That one is fixable in place — sign in
again with 'galopin auth login'; no new machine id, no re-enroll.
`

// exitError carries the process exit code main should use.
type exitError struct {
	code int
	err  error
}

func (e exitError) Error() string { return e.err.Error() }
func (e exitError) Unwrap() error { return e.err }

// writeRevokedMarker records that machineID was revoked, so a restarted run
// with the same id exits cleanly instead of dialling into another 4403.
func writeRevokedMarker(stateDir, machineID string) error {
	return fsutil.WriteFileAtomic(filepath.Join(stateDir, revokedMarkerFileName), []byte(machineID+"\n"), 0o600)
}

func revokedMarkerMatches(stateDir, machineID string) bool {
	body, err := fsutil.ReadFileOrEmpty(filepath.Join(stateDir, revokedMarkerFileName))
	return err == nil && body != nil && strings.TrimSpace(string(body)) == machineID
}

// rotateMachineID gives the machine a fresh identity: what a re-enroll means
// to Cerea (a new pending device), and the only way past a revoked id.
func rotateMachineID(stateDir string) (string, error) {
	_ = os.Remove(filepath.Join(stateDir, revokedMarkerFileName))
	if err := os.Remove(filepath.Join(stateDir, machineIDFileName)); err != nil && !os.IsNotExist(err) {
		return "", err
	}
	return loadOrMintMachineID(filepath.Join(stateDir, machineIDFileName))
}

func terminalPolicyWord(pol policy.Policy) string {
	if pol.TerminalAllowed() {
		return policy.TerminalAllowed
	}
	return policy.TerminalDenied
}

func commandShellPolicyWord(pol policy.Policy) string {
	if pol.CommandShellAllowed() {
		return policy.TerminalAllowed
	}
	return policy.TerminalDenied
}

// agentToolsDir is where galopin installs its opencode tools: beside the
// state, unless the machine's policy opted out — then "" and galopin installs
// nothing and sets no OPENCODE_CONFIG_DIR.
func agentToolsDir(pol policy.Policy, stateDir string) string {
	if !pol.AgentToolsAllowed() {
		return ""
	}
	return filepath.Join(stateDir, "opencode-tools")
}

func agentToolsPolicyWord(pol policy.Policy) string {
	if pol.AgentToolsAllowed() {
		return policy.TerminalAllowed
	}
	return policy.TerminalDenied
}

func relayedCoordinationPolicyWord(pol policy.Policy) string {
	if pol.RelayedCoordinationAllowed() {
		return policy.TerminalAllowed
	}
	return policy.TerminalDenied
}

func projectConfigPolicyWord(pol policy.Policy) string {
	if pol.ProjectConfigAllowed() {
		return policy.TerminalAllowed
	}
	return policy.TerminalDenied
}

func backgroundSubagentsPolicyWord(pol policy.Policy) string {
	if pol.BackgroundSubagentsAllowed() {
		return policy.TerminalAllowed
	}
	return policy.TerminalDenied
}

// autoAcceptRetired is what hello's policy.autoAccept says now: auto-accept no
// longer exists, and the field stays for one release only because Cerea's hello
// schema still requires it.
const autoAcceptRetired = "denied"

// permissionInfo is the permission part of the hello policy: the ceiling, so the
// panel can say what a session's Allow still cannot do instead of leaving a
// refusal to explain it.
func permissionInfo(pol policy.Policy) link.PermissionInfo {
	// The local deny as a ceiling (empty on a machine with no --deny).
	max := map[string]string{}
	c := pol.Permission.Ceiling()
	for _, k := range c.Keys() {
		max[k] = string(c.Of(k))
	}
	return link.PermissionInfo{Max: max}
}

func orEmptyStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// resolveBackendKind is the backend run starts: none for --connectors-only,
// else the --backend flag when given, else none for a machine enrolled with
// --connectors-only, else the default (opencode, which the empty string
// stands for).
func resolveBackendKind(flag string, connectorsOnly bool, creds *credentials) string {
	if connectorsOnly || (flag == "" && creds.Mode == modeConnectors) {
		return backendNone
	}
	if flag == "" && creds.Engine == engineGoose {
		return backendGoose
	}
	if flag == "" && creds.Engine == engineVibe {
		return backendVibe
	}
	return flag
}

// backendNone is the internal backend of a connectors-only run: no coding agent.
const backendNone = "none"

// waitForLink blocks until shutdown or the link ends. A revoke (4403) writes
// the revoked marker and says so; revoked is true for it.
func waitForLink(ctx context.Context, linkErr <-chan error, stateDir, machineID string) (revoked bool, runErr error) {
	select {
	case <-ctx.Done():
		logf("shutting down")
	case err := <-linkErr:
		if errors.Is(err, link.ErrRevoked) {
			revoked = true
			_ = writeRevokedMarker(stateDir, machineID)
			fmt.Fprint(os.Stderr, revokedHelp)
			runErr = exitError{code: exitRevoked, err: err}
		} else if err != nil && !errors.Is(err, context.Canceled) {
			logf("link stopped: %v", err)
			runErr = err
		}
	}
	return revoked, runErr
}

// runConnectorsOnly is `run --connectors-only` (PROTOCOL.md §10.2): the link to
// Cerea with no coding agent behind it. Nothing of opencode is started; the
// machine answers the connector ops and the mcp frames, and every other op
// unsupported.
func runConnectorsOnly(ctx context.Context, opts *runOptions, creds *credentials, credsPath, stateDir, mcpPath, cereaOrigin, machineID, machineName string, sh *shim, pol policy.Policy) error {
	auditLog, err := newAuditLogger(stateDir)
	if err != nil {
		return err
	}
	defer auditLog.Close()
	mc := &machine{pol: pol, agents: opts.agents}
	mc.upgradeSelf = selfUpgrade(credsPath)
	mc.credsPath = credsPath
	mc.policyPath = filepath.Join(stateDir, policyFileName)
	mc.ownPaths = append(ownPaths(stateDir, credsPath, mcpPath), issuedSecretFiles(creds)...)
	mc.AttachAudit(auditLog)
	if err := mc.AttachBrowserStage(stateDir); err != nil {
		logf("browser staging is off: %v", err)
	}
	connectors := mc.startConnectors(stateDir, mcpPath)
	defer connectors.Shutdown()
	go connectors.Watch(ctx)
	go mc.sharedFiles.RunUndoSweeper(ctx)
	if !connectors.Configured() {
		logf("no %s yet: create %s to offer MCP servers to the chat (docs: local connectors)", mcpConfigFileName, mcpPath)
	}
	stopEndpoint := startLocalAgentEndpoint(ctx, stateDir, &localAgentSource{hub: connectors, calls: func() machineCaller {
		if mc.lnk == nil {
			return nil
		}
		return mc.lnk
	}})
	defer stopEndpoint() // its port is free again when this returns

	cfg := link.Config{
		CereaOrigin: cereaOrigin,
		MachineID:   machineID,
		MachineName: machineName,
		Cred:        sh,
		Hello: func() link.Hello {
			h := connectorsHello(effectiveUpgradePolicy(pol, mc.policyPath), opts.agentUnavailable)
			if mc.agents != nil {
				h.Machine.Capabilities["agents"] = true
			}
			return h
		},
		// Remembered also while no agent could be started.
		OnOwnModels: func(word *bool) {
			if _, err := pol.Cerea.Set(word); err != nil {
				logf("warning: could not remember what the administrator allows: %v", err)
			}
		},
		Handler: mc,
		Mcp:     mc,
		Logf:    func(format string, args ...any) { logf(format, args...) },
	}
	// An agent machine whose backend would not start is still an agent machine to Cerea, so it
	// sends its pairing code; a connectors one does not.
	if opts.agentUnavailable != "" {
		pair := newPairCodeSender(credsPath, opts.pairCode)
		hello := cfg.Hello
		cfg.Hello = func() link.Hello {
			h := hello()
			h.PairingCode = pair.code
			return h
		}
		cfg.OnWelcome = pair.welcomed
	}
	lnk := link.New(cfg)
	mc.AttachLink(lnk)
	sh.onExpired = func(message string) {
		_ = lnk.PublishCredentialState("expired", message)
	}
	go watchRemoteUpgrade(ctx, mc.policyPath, pol, policyPollEvery, func() {
		logf("remote upgrade turned off in policy.json: reconnecting so Cerea learns of it")
		lnk.Reconnect()
	})
	logf("connectors machine started (no coding agent)")

	linkErr := make(chan error, 1)
	go func() { linkErr <- lnk.Run(ctx) }()
	revoked, runErr := waitForLink(ctx, linkErr, stateDir, machineID)

	_ = lnk.Close()
	connectors.Shutdown()
	if revoked {
		revokeCtx, cancelRevoke := context.WithTimeout(context.Background(), 15*time.Second)
		if err := revokeRefreshToken(revokeCtx, credsPath); err != nil {
			logf("could not revoke this machine's refresh token at the IdP: %v", err)
		} else {
			logf("revoked this machine's refresh token at the IdP")
		}
		cancelRevoke()
	}
	return runErr
}

// connectorsHello is buildConnectorsHello, or, for an agent machine whose backend would not start
// (agentUnavailable), the same hello as an agent machine with no backend: it stays an agent machine
// for Cerea, offers connectors, and carries the reason as a policy warning.
func connectorsHello(pol policy.Policy, agentUnavailable string) link.Hello {
	h := buildConnectorsHello(pol)
	if agentUnavailable != "" {
		h.Machine.Mode = "agent"
		h.Policy.Warnings = []string{agentUnavailable}
	}
	return h
}

// buildConnectorsHello is the hello of a connectors-only machine
// (PROTOCOL.md §10.2): no backend, mode "connectors", every capability false
// but mcp, browserStage and sharedFileSave, and a policy that offers nothing of a coding machine.
func buildConnectorsHello(pol policy.Policy) link.Hello {
	h := buildHelloBase(pol)
	h.Backends = []link.BackendInfo{}
	h.Machine = link.MachineInfo{Mode: "connectors", Capabilities: map[string]bool{
		"files": false, "fileSearch": false, "fileWatch": false, "fileWrite": false, "git": false,
		"terminal": false, "delegateProfiles": false, "mcp": true, "browserStage": true, "sharedFileSave": true,
	}}
	h.Policy.Files = filesOff
	h.Policy.FileWrite = fileWriteDenied
	h.Policy.Terminal = policy.TerminalDenied
	h.Policy.CommandShell = policy.TerminalDenied
	h.Policy.AgentTools = policy.TerminalDenied
	h.Policy.RelayedCoordination = policy.TerminalDenied
	h.Policy.ProjectConfig = policy.TerminalDenied
	h.Policy.BackgroundSubagents = policy.TerminalDenied
	h.Policy.Warnings = nil
	return h
}

// sessionTagFunc is the shim's resolver: the top-level session a gateway call
// belongs to, so a subagent's usage counts toward its parent. An engine that
// names its session on the request (opencode: x-session-id) is believed; one
// that does not (an ACP agent) is attributed to the one session whose turn is
// running, and to none when there are several, since a guess would put one
// session's cost on another.
func sessionTagFunc(mat *sessions.Materializer) func(string) string {
	return func(engineSessionID string) string {
		if engineSessionID != "" {
			return mat.RootOf(engineSessionID)
		}
		roots := map[string]bool{}
		for _, id := range mat.TrackedIDs() {
			if st, ok := mat.Status(id); ok && (st == backend.StatusBusy || st == backend.StatusRetry) {
				roots[mat.RootOf(id)] = true
			}
		}
		if len(roots) != 1 {
			return ""
		}
		for r := range roots {
			return r
		}
		return ""
	}
}

// diffProtect is the predicate galopin's own diffs use to avoid reading a path
// into a diff: galopin's own state, the credential stores, and the files a
// read of which is already sensitive (.env). A rollback asks it too before it
// writes a path, so what may be read but not changed is protected as well.
func diffProtect(pr decide.Protected) filediff.Protect {
	return func(workspace, path string) bool {
		rq := decide.Request{Key: "read", Patterns: []string{path}, Workspace: workspace}
		edit := rq
		edit.Key = "edit"
		for _, q := range []decide.Request{rq, edit} {
			if _, hit := pr.SecretHit(q); hit {
				return true
			}
			if _, hit := pr.OwnHit(q); hit {
				return true
			}
		}
		_, sensitive := decide.Classify(decide.Policy{Protected: pr}, rq)
		return sensitive
	}
}

// inContainerForAgents is inContainer, replaced by tests that look for agents in one.
var inContainerForAgents = inContainer

// inContainer reports whether galopin runs inside a Docker or Podman container.
func inContainer() bool {
	for _, marker := range []string{"/.dockerenv", "/run/.containerenv"} {
		if _, err := os.Stat(marker); err == nil {
			return true
		}
	}
	return false
}
