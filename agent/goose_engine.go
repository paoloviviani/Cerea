package main

// goose as a supported engine (ADR 0110): galopin runs `goose acp` through its
// ACP backend with a config galopin writes, never the user's.
//
//	<state dir>/goose/                GOOSE_PATH_ROOT of the supervised goose
//	  config/config.yaml              provider, model, approve mode, telemetry off
//	  config/custom_providers/galopin.json   OpenAI-compatible, galopin's proxy + secret
//	  data/sessions -> the user's own goose session store (amendment: sessions are
//	                  shared with goose Desktop and the editor extensions)
//	  data/model_catalog              a plain file, so that goose keeps its built-in
//	                  model catalogue (blockGooseModelCatalog)
//	  state/                          logs
//
// The session store is the one thing deliberately shared: everything else goose
// reads (config, extensions, secrets) is galopin's.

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
	"strings"
	"time"

	"gopkg.in/yaml.v3"

	"galopin/internal/backend"
	"galopin/internal/fsutil"
	"galopin/internal/policy"
	"galopin/packaging"
)

const (
	engineOpencode = "opencode"
	engineGoose    = "goose"

	// backendGoose is run's internal backend kind for a goose machine.
	backendGoose = "goose"

	// goose's provider id for galopin's proxy, in the engine's own config and
	// in the user's (galopin goose setup).
	gooseProviderID = "galopin"
)

// goose's manifest is engines/goose.json (C314): its modes (approve asks before
// every tool call, goose 1.60 removed chat mode; auto never asks and smart_approve
// asks only for "sensitive" tools by goose's own judgement, so both are hidden),
// its strip list, its pin and its wiring live there.
var (
	gooseManifest    = manifestEngine("goose")
	gooseModeApprove = gooseManifest.Modes.Safe
	gooseHiddenModes = gooseManifest.Modes.Hidden
	// gooseEnvOverride names the one way to run a goose other than the verified copy.
	gooseEnvOverride = gooseManifest.Binary.OverrideEnv
	// gooseInstallDirName is where the install line puts the pinned goose, beside
	// galopin and in a directory of galopin's own: it never replaces a goose the
	// user installed themselves (~/.local/bin/goose, Homebrew).
	gooseInstallDirName = gooseManifest.Binary.InstallDir
)

// validEngine says a computer can be paired with e. Claude Code is found beside
// the pairing's engine, never paired with.
func validEngine(e string) bool {
	return e == "" || e == engineOpencode || e != engineClaude && manifestEngine(e) != nil
}

// gooseRootFor is the supervised goose's GOOSE_PATH_ROOT, beside the credentials.
func gooseRootFor(credsPath string) string { return gooseManifest.homeFor(credsPath) }

// gooseModel is one entry of the generated provider's models list. Images is written only
// when the gateway says so: goose then judges by its own catalogue, which does not know
// models newer than the pinned goose and drops their images without an error.
type gooseModel struct {
	ID      string
	Context int
	Images  bool
}

// gooseModels turns the gateway catalogue into goose's models (chat models
// only, sorted by id so the file is stable).
func gooseModels(models []gatewayModel) []gooseModel {
	var out []gooseModel
	for _, m := range gooseManifest.engineModels(models) {
		out = append(out, gooseModel{ID: m.ID, Context: m.Context, Images: m.Images})
	}
	return out
}

// gooseProviderSpec is what goose's declarative custom-provider file holds.
// The file is goose's own format (a custom_providers/<name>.json, goose 1.57).
type gooseProviderSpec struct {
	Name                    string            `json:"name"`
	Engine                  string            `json:"engine"`
	DisplayName             string            `json:"display_name"`
	Description             string            `json:"description"`
	BaseURL                 string            `json:"base_url"`
	Models                  []gooseModelSpec  `json:"models"`
	SupportsStreaming       bool              `json:"supports_streaming"`
	RequiresAuth            bool              `json:"requires_auth"`
	Headers                 map[string]string `json:"headers,omitempty"`
	SessionIDHeaderOverride string            `json:"session_id_header_override,omitempty"`
}

type gooseModelSpec struct {
	Name           string `json:"name"`
	ContextLimit   int    `json:"context_limit"`
	SupportsVision bool   `json:"supports_vision,omitempty"`
}

// gooseProviderJSON renders the provider file for the proxy at shimAddr. The
// secret rides as an Authorization header (requires_auth false: goose then asks
// for no key), so the one file is all any goose needs. sessionHeader makes goose
// send its own session id as x-session-id, which the proxy uses to tag usage by
// the exact session; it is for the engine's file only (the user's own sessions
// are not Cerea's).
func gooseProviderJSON(shimAddr, secret string, models []gooseModel, sessionHeader bool) ([]byte, error) {
	em := make([]engineModel, len(models))
	for i, m := range models {
		em[i] = engineModel{ID: m.ID, Context: m.Context, Images: m.Images}
	}
	f := gooseManifest.fileFor("config/custom_providers/" + gooseProviderID + ".json")
	f.SessionHeader = sessionHeader
	return gooseManifest.renderFile(f, gooseManifest.templateData(shimAddr, secret, em, sessionHeader))
}

func gooseDefaultModel(models []gooseModel) string {
	if len(models) == 0 {
		return placeholderModelID
	}
	return models[0].ID
}

// gooseConfiguredModels is the models galopin wrote into goose's provider file,
// with the ids and names a session reports: what is offered before any session has
// reported them (goose names its models only when a session is opened).
func gooseConfiguredModels(root string) []backend.Model {
	var out []backend.Model
	for _, m := range gooseProviderModels(root) {
		if m == placeholderModelID {
			continue
		}
		out = append(out, backend.Model{ID: m, Label: m})
	}
	return out
}

// gooseProviderModels is the model ids of galopin's custom provider file; an
// absent or unreadable file has none.
func gooseProviderModels(root string) []string {
	body, err := os.ReadFile(filepath.Join(root, "config", "custom_providers", gooseProviderID+".json"))
	if err != nil {
		return nil
	}
	var spec gooseProviderSpec
	if err := json.Unmarshal(body, &spec); err != nil {
		return nil
	}
	var ids []string
	for _, m := range spec.Models {
		ids = append(ids, m.Name)
	}
	return ids
}

// gooseCustomProviderModel says whether id is one of the models of galopin's custom
// provider in the supervised goose's config (config/custom_providers/galopin.json,
// whose base URL is galopin's proxy). An absent or unreadable file is no model.
func gooseCustomProviderModel(root, id string) bool {
	return slices.Contains(gooseProviderModels(root), id)
}

// gooseModelProvider is the ACP backend's ModelProvider for goose: the gateway
// provider id for a model of galopin's custom provider, "" for any other — a model of
// another provider is local, not a gateway model, and the free-model gate refuses it.
// This asks which provider to stamp, not whether an id is already a gateway model
// (policy.IsGatewayModel); keep it reading the provider file. The provider file is
// read on every call, so a `models refresh` that rewrote it counts without a restart.
func gooseModelProvider(root string) func(modelID string) string {
	return func(modelID string) string {
		if gooseCustomProviderModel(root, modelID) {
			return policy.GatewayProviderID
		}
		return ""
	}
}

// gooseEngineConfigYAML is the supervised goose's config.yaml. GOOSE_MODE is
// also set in the environment (goose_engine.go gooseEnv): both say approve.
func gooseEngineConfigYAML(defaultModel string) string {
	data := gooseManifest.templateData("", "", []engineModel{{ID: defaultModel}}, false)
	b, err := gooseManifest.renderFile(gooseManifest.fileFor("config/config.yaml"), data)
	if err != nil {
		panic(err) // the embedded template is checked by tests
	}
	return string(b)
}

// writeGooseEngineConfig writes (or rewrites) the supervised goose's config
// under root from the credentials' proxy and the discovered models, and makes
// its session store the user's own.
func writeGooseEngineConfig(root string, creds *credentials, models []gatewayModel) error {
	if err := gooseManifest.writeConfig(root, creds, models); err != nil {
		return err
	}
	return linkGooseSessions(root)
}

// gooseUserDataDir is where the user's own goose keeps its data: the session
// store is <it>/sessions. It follows goose's own rule: GOOSE_PATH_ROOT/data,
// else XDG_DATA_HOME or ~/.local/share, then "goose".
func gooseUserDataDir() (string, error) {
	if r := os.Getenv("GOOSE_PATH_ROOT"); r != "" {
		return filepath.Join(r, "data"), nil
	}
	if x := os.Getenv("XDG_DATA_HOME"); x != "" && filepath.IsAbs(x) {
		return filepath.Join(x, "goose"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".local", "share", "goose"), nil
}

// gooseUserConfigDir is the user's own goose config directory (setup writes
// there; the engine never does).
func gooseUserConfigDir() (string, error) {
	if r := os.Getenv("GOOSE_PATH_ROOT"); r != "" {
		return filepath.Join(r, "config"), nil
	}
	if x := os.Getenv("XDG_CONFIG_HOME"); x != "" && filepath.IsAbs(x) {
		return filepath.Join(x, "goose"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".config", "goose"), nil
}

// ownGooseSessionsMark says the store under galopin's root is galopin's own, as
// it once was for a goose only discovered; carry.go moves it to the user's.
const ownGooseSessionsMark = "own-sessions"

// linkGooseSessions makes <root>/data/sessions a symlink to the user's own
// session store, so galopin's sessions and the user's are one list; unless this
// root still has a store of its own.
func linkGooseSessions(root string) error {
	if _, err := os.Stat(filepath.Join(root, "data", ownGooseSessionsMark)); err == nil {
		return nil
	}
	userData, err := gooseUserDataDir()
	if err != nil {
		return err
	}
	target := filepath.Join(userData, "sessions")
	if err := os.MkdirAll(target, 0o700); err != nil {
		return fmt.Errorf("creating the goose session store %s: %w", target, err)
	}
	link := filepath.Join(root, "data", "sessions")
	if cur, err := os.Readlink(link); err == nil {
		if cur == target {
			return nil
		}
		if err := os.Remove(link); err != nil {
			return err
		}
	} else if _, statErr := os.Lstat(link); statErr == nil {
		// A real directory (an isolated store from before): keep it aside.
		if err := os.Rename(link, link+".isolated-"+time.Now().Format("20060102-150405")); err != nil {
			return err
		}
	}
	return os.Symlink(target, link)
}

// blockGooseModelCatalog keeps a goose that galopin starts on the model catalogue its
// release ships. At its start goose downloads models.dev's catalogue and, when it changed,
// swaps it in under a lock that its provider setup, in the first session/new or
// session/load, takes twice for reading: a swap that lands between the two reads deadlocks
// goose for good (goose 1.63.0, model_info_for_provider_model), and every call then times
// out. goose has no setting for it, so a plain file stands where it would save the
// download: the save fails before the swap, and goose logs a warning. What the built-in
// catalogue does not know about a newer model comes from galopin's provider file (context
// window, images); the gateway sets the output limit when a request names none.
// Check whether this is still needed when the goose pin moves (packaging/goose-version).
func blockGooseModelCatalog(root string) error {
	path := filepath.Join(root, "data", "model_catalog")
	if fi, err := os.Lstat(path); err == nil {
		if fi.Mode().IsRegular() {
			return nil
		}
		// A cache an earlier run downloaded, in goose's galopin-owned home.
		if err := os.RemoveAll(path); err != nil {
			return fmt.Errorf("removing goose's downloaded model catalogue %s: %w", path, err)
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, []byte("galopin keeps goose on its built-in model catalogue: do not delete this file.\n"), 0o600)
}

// gooseEnv is the supervised goose's environment: the caller's, with every
// provider credential and GOOSE_* setting removed and galopin's put in.
func gooseEnv(root string, base []string) []string { return gooseManifest.environ(root, base) }

// gooseBinary is the goose galopin runs: the verified, pinned copy the install
// line put in galopin's own directory. A goose from PATH is not used, whatever it
// is. An override is possible only by setting GALOPIN_GOOSE_BIN, which `run` logs
// loudly (see gooseOverrideWarning).
func gooseBinary() (string, error) {
	cmd, err := gooseManifest.command()
	if err != nil {
		return "", err
	}
	return cmd[0], nil
}

// gooseOverrideWarning is non-empty when goose comes from the override, and says so.
func gooseOverrideWarning() string { return gooseManifest.overrideWarning() }

// gooseInstalledNote says whether goose is there and whether it is the pinned release.
func gooseInstalledNote() string {
	bin, err := gooseBinary()
	if err != nil {
		return "warning: " + err.Error()
	}
	if v := gooseVersionOf(bin); v != "" && v != packaging.GooseVersion() {
		return fmt.Sprintf("warning: %s is goose %s; galopin is tested with %s", bin, v, packaging.GooseVersion())
	}
	return "goose found at " + bin + "."
}

func gooseVersionOf(bin string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--version").Output()
	if err != nil {
		return ""
	}
	f := strings.Fields(packaging.Plain(out))
	if len(f) == 0 {
		return ""
	}
	return f[len(f)-1]
}

// startGooseBackend starts the ACP backend over `goose acp` (see startEngineBackend).
func startGooseBackend(ctx context.Context, opts *runOptions, credsPath, stateDir string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) (runningBackend, error) {
	return startEngineBackend(ctx, gooseManifest, nil, credsPath, pol, protect, logf)
}

// askForDelegations takes back an "always" for goose's delegate tool in
// galopin's goose: it would run unasked, and what a delegation names is only
// checked on its ask (acp/pin.go).
func askForDelegations(root string) error {
	path := filepath.Join(root, "config", "permission.yaml")
	body, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var doc map[string]map[string][]string
	if err := yaml.Unmarshal(body, &doc); err != nil {
		return err
	}
	allowed := doc["user"]["always_allow"]
	kept := slices.DeleteFunc(slices.Clone(allowed), func(t string) bool { return t == "delegate" })
	if len(kept) == len(allowed) {
		return nil
	}
	doc["user"]["always_allow"] = kept
	if body, err = yaml.Marshal(doc); err != nil {
		return err
	}
	return fsutil.WriteFileAtomic(path, body, 0o600)
}
