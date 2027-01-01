package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/decide"
	"galopin/internal/policy"
)

// inferOwnProviders reads an opencode computer's choice to keep opencode's own providers
// from the opencode.json enroll wrote, when policy.json does not say (paired before it
// was recorded): no enabled_providers key means they were kept. Read only, and only from
// galopin's own file for this pairing: a missing, unreadable or foreign one says nothing,
// and neither does one outside the protected folders (agents could write it).
func inferOwnProviders(pol *policy.Policy, creds *credentials, protected decide.Protected) {
	if pol.AllowEngineProviders != nil || creds == nil || creds.Engine != "" ||
		creds.Mode == modeConnectors || creds.OpencodeConfig == "" || creds.ShimSecret == "" {
		return
	}
	path, err := filepath.EvalSymlinks(creds.OpencodeConfig)
	if err != nil {
		return
	}
	if _, own := protected.OwnHit(decide.Request{Key: "read", Patterns: []string{path}}); !own {
		return
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	cfg := parseOpencodeJSON(raw)
	var providers map[string]struct {
		Options struct {
			APIKey string `json:"apiKey"`
		} `json:"options"`
	}
	// The proxy secret of this pairing marks the file as the one enroll wrote.
	if cfg == nil || json.Unmarshal(cfg["provider"], &providers) != nil ||
		providers[policy.GatewayProviderID].Options.APIKey != creds.ShimSecret {
		return
	}
	if _, listed := cfg["enabled_providers"]; listed {
		return
	}
	kept := true
	pol.AllowEngineProviders = &kept
}

// ownModelsFileName keeps welcome.features.ownModels in the state directory.
const ownModelsFileName = "own-models"

// loadMachinePolicy is policy.json as `run` and `policy show` read it: with what an older
// one leaves to the pairing's opencode.json, and whether a project's own setup loads.
// creds may be nil.
func loadMachinePolicy(stateDir string, creds *credentials) (policy.Policy, error) {
	pol, err := policy.Load(filepath.Join(stateDir, policyFileName))
	if err != nil {
		return pol, err
	}
	pol.Cerea = policy.LoadOwnModelsGate(filepath.Join(stateDir, ownModelsFileName))
	home, _ := os.UserHomeDir()
	inferOwnProviders(&pol, creds, decide.NewProtected(home, stateDir))
	if creds != nil && creds.Mode != modeConnectors {
		applyProjectRules(&pol, creds.Engine)
	}
	return pol, nil
}

// applyProjectRules settles whether a project's own setup loads beside the engine's own
// providers. Only opencode takes providers from a repository. A pairing made under the
// current rules loads it; an older one does not.
func applyProjectRules(pol *policy.Policy, engine string) {
	opencode := engine == "" || engine == engineOpencode
	current := pol.PairingRules >= policy.CurrentPairingRules
	pol.ProjectConfigOff = opencode && pol.OwnPaired() && !current
	pol.UnpinnedProject = opencode && pol.OwnPaired() && current
	if pol.ProjectConfigOff {
		fmt.Fprintln(os.Stderr, "warning: a project's own setup is not loaded on this computer, because it keeps opencode's own providers "+
			"and was paired before this was allowed. Pair this computer again to load it.")
	}
}

// ignoreUnpinnedProjectConfig turns project config off for this run when the opencode.json
// opencode starts with has no provider allowlist: opencode is started that way then, and what
// galopin reports has to match. A computer that keeps opencode's own providers, paired under
// the current rules, has no allowlist by choice.
func ignoreUnpinnedProjectConfig(pol *policy.Policy, configPath string, logf func(string, ...any)) {
	if !pol.ProjectConfigAllowed() || (pol.UnpinnedProject && configPath != "") || backendopencode.PinsProviders(configPath) {
		return
	}
	pol.ProjectConfigOff = true
	logf("warning: project config is ignored: opencode's config (%s) does not limit it to the gateway's provider", cmp.Or(configPath, "none"))
}
