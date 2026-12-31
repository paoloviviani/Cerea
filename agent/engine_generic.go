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

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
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
func startEngineBackend(ctx context.Context, m *engineManifest, credsPath string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) (runningBackend, error) {
	if err := engineRefusal(m.ID); err != nil {
		return nil, err
	}
	cmd, err := m.command()
	if err != nil {
		return nil, err
	}
	if w := m.overrideWarning(); w != "" {
		logf("%s", w)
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
	}
	acpBackend := backendacp.New(cfg)
	if err := acpBackend.Start(ctx); err != nil {
		return nil, fmt.Errorf("starting %s: %w", m.DisplayName, err)
	}
	return acpBackend, nil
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
	case "vibe-config-toml":
		// Only a model whose config.toml entry names galopin's proxy as its provider is
		// a gateway model (engine list and session-reported models alike).
		cfg.ModelProvider = vibeModelProvider(home)
		cfg.Models = func() []backend.Model { return vibeConfiguredModels(home) }
		// rewritten while Vibe runs: a new session reads it again, an open one when told to
		cfg.ModelsCurrent, cfg.ReloadCommand = true, "/reload"
		// a skipped or failed model refresh leaves an older config.toml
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
		case "vibe-skill":
			// Vibe runs without it: only its model is not told what galopin's tools are for.
			if err := writeVibeToolsSkill(home, cfg.Tools); err != nil {
				logf("vibe: the skill for galopin's tools: %v", err)
			}
		}
	}
	return nil
}
