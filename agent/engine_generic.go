package main

// The generic ACP engine (C314): starts any built-in manifest engine through the ACP
// backend. The protocol, permission and mode-guard logic is the backend's
// (internal/backend/acp); this file only turns a manifest into its Config.

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"gopkg.in/yaml.v3"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	"galopin/internal/localmcp"
	"galopin/internal/policy"
	"galopin/packaging"
)

// errEngineRefused is why an engine cannot run: its wiring is none, or its manifest was refused.
func engineRefusal(id string) error {
	if err, ok := engineRejected[id]; ok {
		return fmt.Errorf("engine %s is not offered: %w", id, err)
	}
	m := manifestEngine(id)
	if m == nil {
		return fmt.Errorf("engine %q has no manifest (offered: %s)", id, strings.Join(manifestEngineIDs(), ", "))
	}
	if m.Wiring.Type == wiringNone {
		return fmt.Errorf("engine %s is refused: it cannot be pointed at the gateway (%s)", m.ID, m.Wiring.Reason)
	}
	return nil
}

// engineEnvForEnvWiring is the environment of an engine wired by variables: the base
// without the stripped prefixes, plus the manifest's wiring variables with {proxy_url}
// and {proxy_token} filled from the credentials. The secret is in the agent's
// environment, which every command the agent runs inherits: config-file wiring is
// preferred where the agent supports it.
func (m *engineManifest) wiringEnv(base []string, creds *credentials) ([]string, error) {
	if creds.ShimPort == 0 || creds.ShimSecret == "" {
		return nil, fmt.Errorf("the credential file records no proxy port or secret: re-run 'galopin enroll'")
	}
	rep := strings.NewReplacer(
		"{proxy_url}", fmt.Sprintf("http://127.0.0.1:%d", creds.ShimPort),
		"{proxy_token}", creds.ShimSecret,
		"{safe_mode}", m.Modes.Safe,
	)
	out := m.environ("", base)
	for k, v := range m.Wiring.Env {
		out = append(out, k+"="+rep.Replace(v))
	}
	return out, nil
}

// startEngineBackend starts the ACP backend for manifest m.
func startEngineBackend(ctx context.Context, m *engineManifest, cmd []string, credsPath string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) (runningBackend, error) {
	if err := engineRefusal(m.ID); err != nil {
		return nil, err
	}
	if cmd == nil {
		var err error
		if cmd, err = m.command(); err != nil {
			return nil, err
		}
	}
	if w := m.overrideWarning(); w != "" {
		logf("%s", w)
	}
	// absolute: the agent starts in another folder than galopin
	credsPath, err := filepath.Abs(credsPath)
	if err != nil {
		return nil, err
	}
	cfg := backendacp.Config{
		Command:         cmd,
		StartupTimeout:  90 * time.Second,
		Tools:           pol.AgentToolsAllowed(),
		Protect:         protect,
		SessionMeta:     m.Flags.SessionMeta,
		Usage:           m.Flags.Usage,
		CompactCommand:  m.Flags.CompactCommand,
		Efforts:         m.Flags.Efforts,
		EffortDefault:   m.Flags.EffortDefault,
		MCPHTTP:         m.Flags.MCPHTTP,
		Name:            m.DisplayName,
		IdleClose:       time.Duration(m.Flags.IdleCloseSeconds) * time.Second,
		ElsewhereWindow: time.Duration(m.Flags.ElsewhereWindowSeconds) * time.Second,
		Rewind:          m.Flags.Rewind,
		Fork:            m.Flags.Fork,
		DeleteExtension: m.Flags.DeleteExtension,
		Subagents:       m.Flags.Subagents,
		HiddenCommands:  m.Flags.HiddenCommands,
		HiddenModes:     m.Modes.Hidden,
		ForceMode:       m.Modes.Safe,
		Logf:            func(format string, args ...any) { logf(format, args...) },
	}
	switch m.Wiring.Type {
	case wiringConfigFile:
		home := m.homeFor(credsPath)
		if _, err := os.Stat(filepath.Join(home, m.Wiring.Files[len(m.Wiring.Files)-1].Path)); err != nil {
			return nil, fmt.Errorf("galopin's %s config is missing under %s: re-run 'galopin enroll --engine %s'", m.DisplayName, home, m.ID)
		}
		cfg.Env = m.environ(home, os.Environ())
		cfg.Dir = home
		cfg.PlanPath = filepath.Join(home, planSessionsFile)
		if err := m.prepare(&cfg, home, pol, protect, logf); err != nil {
			return nil, err
		}
	case wiringEnv:
		creds, err := loadCredentials(credsPath)
		if err != nil {
			return nil, err
		}
		if cfg.Env, err = m.wiringEnv(os.Environ(), creds); err != nil {
			return nil, err
		}
		// No home of its own here: kept in galopin's state directory, one file per engine.
		cfg.PlanPath = filepath.Join(filepath.Dir(credsPath), m.ID+"-"+planSessionsFile)
		cfg.Dir = filepath.Dir(credsPath)
	}
	acpBackend := backendacp.New(cfg)
	if err := acpBackend.Start(ctx); err != nil {
		_ = acpBackend.Stop() // it goes on retrying otherwise
		return nil, fmt.Errorf("starting %s: %w", m.DisplayName, err)
	}
	return acpBackend, nil
}

// startUserEngine starts an ACP engine on the user's own setup (ADR 0180): their
// program, configuration home, environment, keys, sign-in, MCP servers and
// skills, as if started in a terminal. Nothing of theirs is written. galopin
// adds its tools to each session and decides the asks the agent raises.
func startUserEngine(ctx context.Context, m *engineManifest, cmd []string, credsPath string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) (runningBackend, error) {
	home := m.homeFor(credsPath)
	if err := os.MkdirAll(home, 0o700); err != nil {
		return nil, err
	}
	cfg := m.userConfig(cmd, pol, protect, logf)
	cfg.Env = os.Environ()
	userHome, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	cfg.Dir = userHome
	hideUsersTools(m.ID, &cfg, filepath.Dir(credsPath))
	// galopin's own record, kept where Cerea's setup keeps it, so that a session
	// put on Plan there is not forgotten here.
	cfg.PlanPath = filepath.Join(home, planSessionsFile)
	// Closing a session ends the background commands it started. Their config,
	// their environment or a project can turn the shell that leaves them on.
	cfg.KeepShellSessions = m.ID == engineVibe
	acpBackend := backendacp.New(cfg)
	if err := acpBackend.Start(ctx); err != nil {
		_ = acpBackend.Stop()
		return nil, fmt.Errorf("starting %s: %w", m.DisplayName, err)
	}
	return acpBackend, nil
}

// hideUsersTools keeps Cerea's tools of the agent's own settings (usertools.go)
// out of galopin's sessions, which get them for the session instead. The command
// offers nothing there by itself; this also keeps goose from running an entry of
// the earlier, address kind, and Vibe from starting the command at all.
func hideUsersTools(engine string, cfg *backendacp.Config, stateDir string) {
	switch engine {
	case engineGoose:
		// Only for an entry of that kind: it costs each session two more calls.
		if gooseHasToolsAddress() {
			cfg.DropExtension = isUserToolsURL
		}
	case engineVibe:
		cfg.Shadow = func() (string, string) {
			la, ok := readLocalAgentsConfig(stateDir)
			if !ok || userToolsState(engineVibe) != toolsInstalled {
				return "", ""
			}
			return userToolsName, strings.TrimSuffix(la.URL(), localmcp.Path) + localmcp.NonePath
		}
	}
}

// gooseHasToolsAddress says goose's settings hold Cerea's tools as the address
// an earlier 'galopin goose setup' wrote.
func gooseHasToolsAddress() bool {
	paths, _ := userToolsFiles(engineGoose)
	for _, p := range paths {
		body, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		var c struct {
			Extensions map[string]struct {
				URI string `yaml:"uri"`
			} `yaml:"extensions"`
		}
		if yaml.Unmarshal(body, &c) == nil && isUserToolsURL(c.Extensions[gooseExtKey].URI) {
			return true
		}
	}
	return false
}

// userConfig is the ACP backend's Config on the user's own setup: no mode is
// hidden or forced, and no model is the gateway's.
func (m *engineManifest) userConfig(cmd []string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) backendacp.Config {
	return backendacp.Config{
		Command:         cmd,
		StartupTimeout:  90 * time.Second,
		Tools:           pol.AgentToolsAllowed(),
		Protect:         protect,
		SessionMeta:     m.Flags.SessionMeta,
		CompactCommand:  m.Flags.CompactCommand,
		Efforts:         m.Flags.Efforts,
		MCPHTTP:         m.Flags.MCPHTTP,
		Name:            m.DisplayName,
		IdleClose:       time.Duration(m.Flags.IdleCloseSeconds) * time.Second,
		ElsewhereWindow: time.Duration(m.Flags.ElsewhereWindowSeconds) * time.Second,
		Rewind:          m.Flags.Rewind,
		Fork:            m.Flags.Fork,
		DeleteExtension: m.Flags.DeleteExtension,
		Subagents:       m.Flags.Subagents,
		HiddenCommands:  m.Flags.HiddenCommands,
		FreeModes:       append([]string{m.Modes.Safe}, m.Modes.Hidden...),
		// Their own "always allow" runs a call without an ask in any mode.
		NoPlan: true,
		Logf:   func(format string, args ...any) { logf(format, args...) },
	}
}

// prepare runs the manifest's model source and named extensions on cfg: the only
// engine-private code on the start path.
func (m *engineManifest) prepare(cfg *backendacp.Config, home string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) error {
	switch m.ModelSource {
	case "goose-provider-json":
		// Only a model of galopin's custom provider (config.yaml GOOSE_PROVIDER, whose
		// file's base URL is galopin's proxy) is a gateway model; one of any other
		// provider is local, and the free-model gate refuses it.
		cfg.ModelProvider = gooseModelProvider(home)
		cfg.Models = func() []backend.Model { return gooseConfiguredModels(home) }
		cfg.PinProvider = m.Wiring.ProviderID
		// rewritten while goose runs, which reads it again when a model is set
		cfg.ModelsCurrent = true
	case "vibe-config-toml":
		// Only a model whose config.toml entry names galopin's proxy as its provider is
		// a gateway model (engine list and session-reported models alike).
		cfg.ModelProvider = vibeModelProvider(home)
		cfg.Models = func() []backend.Model { return vibeConfiguredModels(home) }
		// rewritten while Vibe runs: a new session reads it again, an open one when told to
		cfg.ModelsCurrent, cfg.ReloadCommand = true, "/reload"
		// a skipped or failed model refresh leaves an older config.toml
		if err := pinVibeSessions(home); err != nil {
			return fmt.Errorf("naming Vibe's session store: %w", err)
		}
		if err := pinVibeShellTools(home); err != nil {
			return fmt.Errorf("turning Vibe's managed shell tools off: %w", err)
		}
		if !pol.VibeSearchAllowed() {
			if err := disableVibeSearch(home); err != nil {
				return fmt.Errorf("turning Vibe's web search off: %w", err)
			}
		}
		if pol.OwnProviders() {
			signIn := sessionVibeSignIn(home)
			env, err := signIn.env(home, cfg.Env)
			if err != nil {
				return err
			}
			cfg.Env = env
			if signIn.ok {
				logf("your own Mistral models use the sign-in in %s", signIn.where())
			} else {
				logf("warning: %s", signIn.missing())
				if signIn.why == "" { // known to be missing, not just out of reach for now
					if err := dropVibeMistral(home); err != nil {
						return fmt.Errorf("taking Vibe's own models out of its config: %w", err)
					}
				}
			}
			cfg.ErrorHint = vibeErrorHint
			cfg.ModelErrorHint = vibeModelErrorHint(home)
		} else if pol.OwnPaired() {
			// Cerea switched outside models off: a config the refresh did not rewrite still has them.
			if err := dropVibeMistral(home); err != nil {
				return fmt.Errorf("taking Vibe's own models out of its config: %w", err)
			}
		}
	}
	for _, e := range m.Extensions {
		switch e {
		case "goose-session-store":
			if v := gooseVersionOf(cfg.Command[0]); v != "" && v != packaging.GooseVersion() {
				logf("warning: goose %s found, galopin is tested with %s (agent/packaging/goose-version)", v, packaging.GooseVersion())
			}
			// The sessions link must exist even if the config was written by an older run.
			if err := linkGooseSessions(home); err != nil {
				return err
			}
			if err := askForDelegations(home); err != nil {
				return fmt.Errorf("making goose ask before it delegates: %w", err)
			}
			// Only a guard against a rare hang: goose runs without it.
			if err := blockGooseModelCatalog(home); err != nil {
				logf("warning: goose may update its model catalogue at start: %v", err)
			}
		case "vibe-trust":
			// Whatever else happened to the trust list, no folder is trusted for this run.
			if err := resetVibeTrust(home); err != nil {
				return err
			}
			// A sign-in choice Vibe guessed itself is guessed again, from the keyring.
			removeInferredVibeAuth(home, logf)
		case "vibe-efforts":
			// read each time: the own models change while galopin runs
			cfg.ModelEfforts = func() map[string][]string { return readVibeEfforts(home) }
			cfg.ModelEffortDefault = vibeModelEffortDefault(home)
			cfg.EffortsPath = filepath.Join(home, vibeSessionEffortsFile)
		case "vibe-instructions":
			removeVibeInstructions(home, logf)
			cfg.BeforeSession = vibeBeforeSession(home, pol.ProjectConfigAllowed(), protect, logf)
			cfg.AfterSession = func() { removeVibeInstructions(home, logf) }
		}
	}
	return nil
}
