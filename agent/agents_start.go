package main

// Starting one agent with galopin's own config for it. The pairing's engine uses
// what enroll wrote; every other one gets its config written here, so that each
// runs through the gateway under the same approval rules (ADR 0180).

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"galopin/internal/policy"
)

// agentOpencodeConfigName is the opencode config galopin writes, beside the
// credentials, for an opencode that is not the pairing's engine.
const agentOpencodeConfigName = "opencode-agent.json"

// agentOpencodeDB is the database of an opencode that is not the pairing's: the
// user's own holds their sessions and saved approvals, which are not galopin's
// to read, delete or obey.
const agentOpencodeDB = "opencode-agent.db"

// sharedOpencodeMark records that opencode ran here on the user's own database,
// as the pairing's: its sessions are there, should it later be only discovered.
const sharedOpencodeMark = "opencode-shared"

// opencodeWasPaired says opencode was once the pairing's here: it ran so, or
// enroll wrote its config.
func opencodeWasPaired(stateDir, credsPath string) bool {
	for _, p := range []string{filepath.Join(stateDir, sharedOpencodeMark), defaultOpencodeConfigPath(credsPath)} {
		if _, err := os.Stat(p); err == nil {
			return true
		}
	}
	return false
}

// opencodeDB is the database to run opencode on, "" for the user's own.
func opencodeDB(stateDir string, own bool) string {
	path := filepath.Join(stateDir, agentOpencodeDB)
	if _, err := os.Stat(path); err != nil && !own {
		return ""
	}
	return path
}

func agentOpencodeConfigFor(credsPath string) string {
	return filepath.Join(filepath.Dir(credsPath), agentOpencodeConfigName)
}

type agentStarter struct {
	opts                runOptions
	creds               credentials // a copy: the shim's refresh loop owns the original
	credsPath, stateDir string
	pol                 policy.Policy
	live                *policy.Live
	sh                  *shim
	paired              string
	// configured is startConfigured, replaced by tests.
	configured func(context.Context, agentFound) (runningBackend, error)
	vibeLoop   sync.Once
}

// errNoModels is a first config that cannot be written: there are no models to
// put in it.
var errNoModels = errors.New("no models to configure it with")

func (s *agentStarter) start(ctx context.Context, f agentFound) (runningBackend, string, string, error) {
	version, detail := "", ""
	if f.own {
		version = ownVersion(ctx, f, s.credsPath)
		var ok bool
		ok, detail = judgeVersion(f.engine, version, testedVersion(f.engine))
		version = strings.TrimPrefix(version, "v")
		switch {
		case ok:
		case f.engine != s.paired:
			return nil, version, detail, fmt.Errorf("%s", detail)
		default:
			// The pairing's ran before galopin looked at versions: it still does.
			detail += " This computer is paired with it, so it is run anyway: update it."
		}
	}
	run := s.startConfigured
	if s.configured != nil {
		run = s.configured
	}
	back, err := run(ctx, f)
	if errors.Is(err, errNoModels) {
		return nil, version, agentName(f.engine) + " could not be set up: the gateway's models could not be listed. galopin tries again.", err
	}
	if err != nil {
		return nil, version, "", err
	}
	if f.engine == engineVibe {
		s.vibeLoop.Do(func() { keepVibeOwnModels(ctx, f.engine, &s.opts, s.creds, s.credsPath, s.pol, s.sh) })
	}
	if version == "" {
		version = back.Version()
	}
	return back, version, detail, nil
}

func (s *agentStarter) startConfigured(ctx context.Context, f agentFound) (runningBackend, error) {
	opts := s.opts
	home, _ := os.UserHomeDir()
	protect := diffProtect(machineProtected(home, s.stateDir, s.credsPath, opts.issuedConfig))
	switch f.engine {
	case engineOpencode:
		pol := s.pol
		if f.engine == s.paired {
			s.refresh(ctx, f.engine)
		} else {
			opts.opencodeConfig = agentOpencodeConfigFor(s.credsPath)
			if err := s.writeOpencodeConfig(ctx, opts.opencodeConfig); err != nil {
				return nil, err
			}
		}
		opts.ownStore = f.engine != s.paired && !opencodeWasPaired(s.stateDir, s.credsPath)
		if f.userSetup {
			// The config written above is only where the gateway's provider is read.
			opts.userSetup, opts.offerConfig, opts.opencodeConfig = true, opts.opencodeConfig, ""
		} else {
			ignoreUnpinnedProjectConfig(&pol, opts.opencodeConfig, logf)
		}
		opts.backendKind, opts.opencodeBin = "opencode", f.cmd[0]
		return startBackend(ctx, &opts, s.stateDir, pol, s.live, logf)
	default:
		m := manifestEngine(f.engine)
		if f.userSetup {
			return startUserEngine(ctx, m, f.cmd, s.credsPath, s.pol, protect, logf)
		}
		if f.engine == s.paired {
			s.refresh(ctx, f.engine)
		} else {
			if f.engine == engineGoose {
				if err := keepOwnGooseSessions(gooseRootFor(s.credsPath)); err != nil {
					return nil, err
				}
			}
			if err := s.writeEngineConfig(ctx, f.engine); err != nil {
				return nil, err
			}
		}
		return startEngineBackend(ctx, m, f.cmd, s.credsPath, s.pol, protect, logf)
	}
}

// refresh brings the pairing's engine config up to date before the engine reads
// it: best effort, a failure keeps the config as it is.
func (s *agentStarter) refresh(ctx context.Context, engine string) {
	refreshAtStart(ctx, engine, &s.opts, s.creds, s.credsPath, s.pol, s.sh)
}

// refreshAtStart re-discovers the gateway's models into the config of the engine
// enroll wrote one for.
func refreshAtStart(ctx context.Context, engine string, opts *runOptions, creds credentials, credsPath string, pol policy.Policy, sh *shim) {
	if opts.noRefreshModels || opts.noShim {
		return
	}
	switch engine {
	case engineOpencode:
		// Only the file enroll recorded, and only when it is the one in use: an
		// explicit --opencode-config (a mock LLM in tests, say) is not ours to
		// rewrite.
		if creds.OpencodeConfig != "" && opts.opencodeConfig == creds.OpencodeConfig {
			refreshModelsAtStart(ctx, &creds, sh.Token)
		}
	case engineGoose:
		refreshGooseAtStart(ctx, &creds, credsPath, sh.Token)
	case engineVibe:
		refreshVibeAtStart(ctx, &creds, credsPath, sh.Token)
	}
}

// keepVibeOwnModels refreshes the user's own Mistral models while Vibe runs.
// Once per run of galopin, not once per try at starting Vibe.
func keepVibeOwnModels(ctx context.Context, engine string, opts *runOptions, creds credentials, credsPath string, pol policy.Policy, sh *shim) {
	if engine != engineVibe || opts.noRefreshModels || opts.noShim || !pol.OwnPaired() {
		return
	}
	go refreshVibeOwnModelsLoop(ctx, vibeHomeFor(credsPath), vibeOwnModelsEvery, func(ctx context.Context) error {
		_, err := refreshVibeConfig(ctx, &creds, credsPath, sh.Token)
		return err
	})
}

// writeEngineConfig writes the config of an ACP engine that is not the pairing's,
// from the gateway's models. One written before stays when they cannot be
// listed; without one the engine is not started.
func (s *agentStarter) writeEngineConfig(ctx context.Context, engine string) error {
	refreshAtStart(ctx, engine, &s.opts, s.creds, s.credsPath, s.pol, s.sh)
	if _, err := os.Stat(agentConfigFor(engine, s.credsPath)); err == nil {
		return nil
	}
	creds := s.creds
	models, err := discoverModels(ctx, &creds, s.sh.Token)
	if err != nil {
		return fmt.Errorf("%w: %v", errNoModels, err)
	}
	if engine == engineGoose {
		return writeGooseEngineConfig(gooseRootFor(s.credsPath), &creds, models)
	}
	return writeVibeEngineConfigWith(vibeHomeFor(s.credsPath), &creds, models, vibeOwnList{}, false)
}

// writeOpencodeConfig writes the config of an opencode that is not the pairing's,
// as enroll would have, on the same terms as writeEngineConfig.
func (s *agentStarter) writeOpencodeConfig(ctx context.Context, path string) error {
	_, statErr := os.Stat(path)
	if statErr == nil && (s.opts.noRefreshModels || s.opts.noShim) {
		return nil
	}
	models, err := discoverModels(ctx, &s.creds, s.sh.Token)
	if err != nil {
		if statErr == nil {
			logf("warning: model refresh skipped: %v", err)
			return nil
		}
		return fmt.Errorf("%w: %v", errNoModels, err)
	}
	return writeAgentOpencodeConfig(path, &s.creds, models, s.pol)
}

func writeAgentOpencodeConfig(path string, creds *credentials, models []gatewayModel, pol policy.Policy) error {
	if creds.ShimPort == 0 || creds.ShimSecret == "" {
		return fmt.Errorf("the credential file records no proxy port or secret: re-run 'galopin enroll'")
	}
	cfg := buildOpencodeConfig(fmt.Sprintf("127.0.0.1:%d", creds.ShimPort), creds.ShimSecret, models, pol.OwnProviders(), false)
	cfg.Permission = staticPermission()
	return writeOpencodeConfig(path, cfg)
}

// discoverModels is the gateway's chat models; an error when it listed none.
func discoverModels(ctx context.Context, creds *credentials, token func(context.Context) (string, error)) ([]gatewayModel, error) {
	ctx, cancel := context.WithTimeout(ctx, modelsRefreshTimeout)
	defer cancel()
	access, err := token(ctx)
	if err != nil {
		return nil, fmt.Errorf("signing in with the stored credential: %w", err)
	}
	models := fetchModels(ctx, creds.Gateway, access, creds.Group)
	if len(modelEntries(models)) == 0 {
		return nil, fmt.Errorf("model discovery failed or listed no chat model (GET %s/models)", strings.TrimSuffix(creds.Gateway, "/"))
	}
	return models, nil
}

// refreshOtherAgents is 'galopin models refresh' for the agents beside the
// pairing's: each config galopin has written for one, best effort.
func refreshOtherAgents(ctx context.Context, creds *credentials, credsPath string, token func(context.Context) (string, error)) {
	paired := creds.Engine
	if paired == "" {
		paired = engineOpencode
	}
	for _, engine := range agentOrder {
		path := agentConfigFor(engine, credsPath)
		if engine == paired {
			continue
		}
		if _, err := os.Stat(path); err != nil {
			continue
		}
		var err error
		switch engine {
		case engineOpencode:
			var models []gatewayModel
			if models, err = discoverModels(ctx, creds, token); err == nil {
				pol, _ := policy.Load(policyPathFor(credsPath))
				err = writeAgentOpencodeConfig(path, creds, models, pol)
			}
		case engineGoose:
			_, err = refreshGooseConfig(ctx, creds, credsPath, token)
		case engineVibe:
			_, err = refreshVibeConfig(ctx, creds, credsPath, token)
		}
		if err != nil {
			logf("warning: %s's models were not refreshed: %v", agentName(engine), err)
		}
	}
}

// agentConfigFor is the file that says galopin has written engine's config for
// an agent beside the pairing's.
func agentConfigFor(engine, credsPath string) string {
	if engine == engineOpencode {
		return agentOpencodeConfigFor(credsPath)
	}
	m := manifestEngine(engine)
	return filepath.Join(m.homeFor(credsPath), m.Wiring.Files[len(m.Wiring.Files)-1].Path)
}
