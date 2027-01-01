package main

// Engine manifests (backlog C314, owner decision 2026-12-18).
//
// An ACP engine is data: a manifest in engines/<id>.json, embedded in the binary,
// read by one generic engine. The manifest says where the pinned binary lives, the
// private home galopin writes, which inherited variables are stripped, how the agent
// is pointed at galopin's proxy (the wiring), which modes are safe and which are
// hidden, and which extras the agent supports. The protocol and permission logic is
// the ACP backend's and does not depend on the engine.
//
// Rules the loader enforces:
//   - the list is closed: manifests are embedded, never read from the machine, and
//     there is no user-supplied command;
//   - an engine names a pin (a version and hashes galopin's installer verifies); an
//     override binary is a loudly logged developer escape, never the default;
//   - wiring is one of env, config-file or none; none is refused (an engine that
//     cannot be pointed at the gateway never runs);
//   - an engine with no always-ask mode (modes.safe) is not offered.
//
// What stays code, by design: the renderers' helper functions (TOML and JSON
// quoting), and the named extensions of an engine that needs private behaviour
// (goose's shared session store, Vibe's trust list, effort record and AGENTS.md).

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"text/template"

	"galopin/packaging"
)

//go:embed engines
var engineFS embed.FS

const (
	wiringEnv        = "env"
	wiringConfigFile = "config-file"
	wiringNone       = "none"
)

type engineBinary struct {
	InstallDir   string    `json:"install_dir"`
	Path         string    `json:"path"`
	Args         []string  `json:"args"`
	OverrideEnv  string    `json:"override_env"`
	OverrideArgs *[]string `json:"override_args"` // absent: same as Args
}

type engineEnvSpec struct {
	StripPrefixes   []string          `json:"strip_prefixes"`
	Set             map[string]string `json:"set"`
	LoopbackNoProxy bool              `json:"loopback_no_proxy"`
}

type engineFileSpec struct {
	Path          string `json:"path"`
	Template      string `json:"template"`
	SessionHeader bool   `json:"session_header"`
}

type engineWiring struct {
	Type       string            `json:"type"`
	ProviderID string            `json:"provider_id"`
	Dirs       []string          `json:"dirs"`
	Files      []engineFileSpec  `json:"files"`
	Env        map[string]string `json:"env"`
	Reason     string            `json:"reason"` // for type none
}

type engineModes struct {
	Safe   string   `json:"safe"`
	Hidden []string `json:"hidden"`
}

type engineFlags struct {
	Usage          bool           `json:"usage"`
	CompactCommand string         `json:"compact_command"`
	SessionMeta    map[string]any `json:"session_meta"`
	Efforts        bool           `json:"efforts"`
	EffortDefault  string         `json:"effort_default"`
	MCPHTTP        bool           `json:"mcp_http"`
	// IdleCloseSeconds and ElsewhereWindowSeconds are how a session shared with
	// a terminal is kept usable there (backendacp.Config).
	IdleCloseSeconds       int      `json:"idle_close_seconds"`
	ElsewhereWindowSeconds int      `json:"elsewhere_window_seconds"`
	Rewind                 bool     `json:"rewind"`
	DeleteExtension        bool     `json:"delete_extension"`
	Fork                   bool     `json:"fork"`
	Subagents              bool     `json:"subagents"`
	HiddenCommands         []string `json:"hidden_commands"`
}

type engineManifest struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
	Pin         string `json:"pin"`
	HomeDir     string `json:"home_dir"`
	// MinContext is the smallest window the engine is told of. Vibe 3.2.9 refuses every
	// new session while its prompt and tools do not fit in the active model's compaction
	// threshold, half of a small window: they need a window of up to 24,000 tokens, and
	// up to 40,000 with a full AGENTS.md (vibeInstructionsMax).
	MinContext int           `json:"min_context"`
	Binary     engineBinary  `json:"binary"`
	Env        engineEnvSpec `json:"env"`
	Wiring     engineWiring  `json:"wiring"`
	Modes      engineModes   `json:"modes"`
	Flags      engineFlags   `json:"flags"`
	// ModelSource names the reader of the config galopin wrote that says which models
	// are the gateway's (code: it parses the file format); extensions are named hooks.
	ModelSource string   `json:"model_source"`
	Extensions  []string `json:"extensions"`
}

// enginePins maps a manifest's pin to the release the installer verifies (the
// version files under packaging/, with their hashes).
var enginePins = map[string]func() string{
	"goose": packaging.GooseVersion,
	"vibe":  packaging.VibeVersion,
	// the adapter; the Claude Code it drives is the user's own
	"claude-agent-acp": packaging.ClaudeAdapterVersion,
}

// knownExtensions and knownModelSources are the code a manifest may name.
var knownExtensions = map[string]bool{
	"goose-session-store": true, "vibe-efforts": true, "vibe-trust": true, "vibe-instructions": true,
}
var knownModelSources = map[string]bool{"": true, "goose-provider-json": true, "vibe-config-toml": true}

func (m *engineManifest) validate() error {
	if m.ID == "" || m.DisplayName == "" {
		return fmt.Errorf("engine manifest needs an id and a display_name")
	}
	switch m.Wiring.Type {
	case wiringEnv:
		if len(m.Wiring.Env) == 0 {
			return fmt.Errorf("engine %s: env wiring sets no variable", m.ID)
		}
	case wiringConfigFile:
		if len(m.Wiring.Files) == 0 || m.Wiring.ProviderID == "" || m.HomeDir == "" {
			return fmt.Errorf("engine %s: config-file wiring needs home_dir, provider_id and files", m.ID)
		}
	case wiringNone:
		if m.Wiring.Reason == "" {
			return fmt.Errorf("engine %s: wiring none needs a reason", m.ID)
		}
	default:
		return fmt.Errorf("engine %s: wiring type %q: want env, config-file or none", m.ID, m.Wiring.Type)
	}
	if m.Wiring.Type == wiringNone {
		return nil // refused at use; nothing else is checked
	}
	if m.Modes.Safe == "" {
		return fmt.Errorf("engine %s: no always-ask mode (modes.safe): the engine is not offered", m.ID)
	}
	for _, h := range m.Modes.Hidden {
		if h == m.Modes.Safe {
			return fmt.Errorf("engine %s: the safe mode %q is also hidden", m.ID, h)
		}
	}
	if _, ok := enginePins[m.Pin]; !ok {
		return fmt.Errorf("engine %s: pin %q has no verified release (binaries are hash-pinned only)", m.ID, m.Pin)
	}
	if m.Binary.Path == "" || m.Binary.InstallDir == "" || m.Binary.OverrideEnv == "" {
		return fmt.Errorf("engine %s: binary needs install_dir, path and override_env", m.ID)
	}
	if strings.Contains(m.Binary.Path, "..") || filepath.IsAbs(m.Binary.Path) {
		return fmt.Errorf("engine %s: binary path must stay inside the install directory", m.ID)
	}
	for _, e := range m.Extensions {
		if !knownExtensions[e] {
			return fmt.Errorf("engine %s: unknown extension %q", m.ID, e)
		}
	}
	if !knownModelSources[m.ModelSource] {
		return fmt.Errorf("engine %s: unknown model_source %q", m.ID, m.ModelSource)
	}
	for _, f := range m.Wiring.Files {
		if strings.Contains(f.Path, "..") || filepath.IsAbs(f.Path) {
			return fmt.Errorf("engine %s: file %q must stay inside the home", m.ID, f.Path)
		}
		if _, err := engineFS.ReadFile("engines/" + f.Template); err != nil {
			return fmt.Errorf("engine %s: template %s: %w", m.ID, f.Template, err)
		}
	}
	return nil
}

// loadEngineManifests parses and validates every embedded manifest. A manifest that
// fails validation is returned in rejected with the reason, never in engines.
func loadEngineManifests() (engines map[string]*engineManifest, rejected map[string]error) {
	engines, rejected = map[string]*engineManifest{}, map[string]error{}
	entries, err := fs.ReadDir(engineFS, "engines")
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		body, _ := engineFS.ReadFile("engines/" + e.Name())
		var m engineManifest
		dec := json.NewDecoder(bytes.NewReader(body))
		dec.DisallowUnknownFields()
		id := strings.TrimSuffix(e.Name(), ".json")
		if err := dec.Decode(&m); err != nil {
			rejected[id] = fmt.Errorf("engine %s: %w", id, err)
			continue
		}
		if m.ID != id {
			rejected[id] = fmt.Errorf("engine manifest %s.json names id %q", id, m.ID)
			continue
		}
		if err := m.validate(); err != nil {
			rejected[id] = err
			continue
		}
		engines[id] = &m
	}
	return
}

var (
	engineManifests, engineRejected = loadEngineManifests()
)

// manifestEngine is the manifest of a built-in ACP engine, nil for an id that has none
// (opencode is not an ACP engine) or whose manifest was refused.
func manifestEngine(id string) *engineManifest { return engineManifests[id] }

// manifestEngineIDs lists the offered ACP engines, sorted.
func manifestEngineIDs() []string {
	ids := make([]string, 0, len(engineManifests))
	for id, m := range engineManifests {
		if m.Wiring.Type != wiringNone {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

// engineModel is one gateway model as a template sees it.
type engineModel struct {
	ID      string
	Display string
	Context int
	Images  bool
	// Efforts are the thinking levels the model offers (effortLevels).
	Efforts []string
}

// engineModels turns the gateway catalogue into the engine's models: chat models only,
// sorted by id, each once, with the context window raised to the manifest's floor.
func (m *engineManifest) engineModels(models []gatewayModel) []engineModel {
	var out []engineModel
	seen := map[string]bool{}
	for _, g := range models {
		if g.ID == "" || (g.Kind != "" && g.Kind != "chat") || seen[g.ID] {
			continue
		}
		seen[g.ID] = true
		ctx := max(g.contextLimit(), m.MinContext)
		images := false
		for _, in := range g.InputModalities {
			if in == "image" {
				images = true
			}
		}
		out = append(out, engineModel{ID: g.ID, Display: g.DisplayName, Context: ctx, Images: images, Efforts: effortLevels(g)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// engineTemplateData is what a manifest's templates are rendered with.
type engineTemplateData struct {
	ProviderID    string
	ShimAddr      string
	Secret        string
	Models        []engineModel
	ModelIDs      []string
	DefaultModel  string
	SafeMode      string
	SessionHeader bool
	AskUserTool   string
	ShowUserTool  string
	// OwnProviders keeps Vibe's own Mistral provider and models next to the gateway's
	// (`enroll --allow-opencode-provider` on Vibe); the vibe template reads these.
	OwnProviders  bool
	MistralModels []vibeMistralModel
	// UserProviders and UserModels are from the user's own Vibe config, as TOML.
	UserProviders string
	UserModels    []vibeUserModel
	AllowedIDs    []string
	// SessionDir is where Vibe keeps sessions, "" for its own default.
	SessionDir string
	// SkillPaths are the folders Vibe loads the user's own skills from.
	SkillPaths []string
	// WebSearch leaves Vibe's web_search tool on: with the engine's own providers,
	// unless --no-vibe-search (policy.VibeSearchAllowed).
	WebSearch bool
}

func (m *engineManifest) templateData(shimAddr, secret string, models []engineModel, sessionHeader bool) engineTemplateData {
	if len(models) == 0 {
		models = []engineModel{{ID: placeholderModelID, Context: max(defaultContextWindow, m.MinContext)}}
	}
	ids := make([]string, len(models))
	for i, mo := range models {
		ids[i] = mo.ID
	}
	return engineTemplateData{
		ProviderID: m.Wiring.ProviderID, ShimAddr: shimAddr, Secret: secret, Models: models, ModelIDs: ids,
		DefaultModel: models[0].ID, SafeMode: m.Modes.Safe, SessionHeader: sessionHeader, AskUserTool: vibeAskUserTool, ShowUserTool: vibeShowUserTool,
		AllowedIDs: ids,
	}
}

var engineTemplateFuncs = template.FuncMap{
	"json":  func(v any) (string, error) { b, err := json.Marshal(v); return string(b), err },
	"toml":  func(s string) string { return tomlString(s) },
	"tomls": func(ss []string) string { return tomlStrings(ss) },
}

// renderFile renders one of the manifest's templates.
func (m *engineManifest) renderFile(f engineFileSpec, data engineTemplateData) ([]byte, error) {
	src, err := engineFS.ReadFile("engines/" + f.Template)
	if err != nil {
		return nil, err
	}
	t, err := template.New(f.Template).Funcs(engineTemplateFuncs).Option("missingkey=error").Parse(string(src))
	if err != nil {
		return nil, err
	}
	data.SessionHeader = f.SessionHeader
	var b bytes.Buffer
	if err := t.Execute(&b, data); err != nil {
		return nil, fmt.Errorf("rendering %s: %w", f.Template, err)
	}
	return b.Bytes(), nil
}

// fileFor is the manifest file spec whose path is path (zero value when none).
func (m *engineManifest) fileFor(path string) engineFileSpec {
	for _, f := range m.Wiring.Files {
		if f.Path == path {
			return f
		}
	}
	return engineFileSpec{}
}

// writeConfig writes the engine's private home from the credentials' proxy and the
// discovered models (config-file wiring). Files are 0600, directories 0700.
func (m *engineManifest) writeConfig(home string, creds *credentials, models []gatewayModel, tweaks ...func(*engineTemplateData)) error {
	if m.Wiring.Type != wiringConfigFile {
		return fmt.Errorf("engine %s has %s wiring: no config home to write", m.ID, m.Wiring.Type)
	}
	if creds.ShimPort == 0 || creds.ShimSecret == "" {
		return fmt.Errorf("the credential file records no proxy port or secret: re-run 'galopin enroll'")
	}
	data := m.templateData(fmt.Sprintf("127.0.0.1:%d", creds.ShimPort), creds.ShimSecret, m.engineModels(models), false)
	for _, tweak := range tweaks {
		tweak(&data)
	}
	for _, d := range m.Wiring.Dirs {
		if err := os.MkdirAll(filepath.Join(home, d), 0o700); err != nil {
			return err
		}
	}
	for _, f := range m.Wiring.Files {
		body, err := m.renderFile(f, data)
		if err != nil {
			return err
		}
		if err := writeFileAtomic(filepath.Join(home, f.Path), body, 0o600); err != nil {
			return fmt.Errorf("writing %s config %s: %w", m.DisplayName, f.Path, err)
		}
	}
	return nil
}

// homeFor is the engine's private home, beside the credentials.
func (m *engineManifest) homeFor(credsPath string) string {
	return filepath.Join(filepath.Dir(credsPath), m.HomeDir)
}

// environ is the engine's environment: base without the stripped prefixes, then the
// manifest's variables. {home}, {safe_mode} and {provider_id} are substituted.
func (m *engineManifest) environ(home string, base []string) []string {
	out := make([]string, 0, len(base)+len(m.Env.Set)+2)
	noProxy := "127.0.0.1,localhost"
	for _, kv := range base {
		name, val, _ := strings.Cut(kv, "=")
		if m.Env.LoopbackNoProxy && (name == "NO_PROXY" || name == "no_proxy") && val != "" {
			noProxy = val + "," + noProxy
		}
		strip := false
		for _, p := range m.Env.StripPrefixes {
			if strings.HasPrefix(name, p) {
				strip = true
				break
			}
		}
		if !strip {
			out = append(out, kv)
		}
	}
	rep := strings.NewReplacer("{home}", home, "{safe_mode}", m.Modes.Safe, "{provider_id}", m.Wiring.ProviderID)
	keys := make([]string, 0, len(m.Env.Set))
	for k := range m.Env.Set {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	pre := []string{}
	for _, k := range keys {
		pre = append(pre, k+"="+rep.Replace(m.Env.Set[k]))
	}
	if m.Env.LoopbackNoProxy {
		pre = append(pre, "NO_PROXY="+noProxy, "no_proxy="+noProxy)
	}
	return append(out, pre...)
}

// command is the argv galopin runs: the pinned copy the installer put in galopin's own
// directory. A binary from PATH is never used. The override variable is the one escape.
func (m *engineManifest) command() ([]string, error) {
	if b := os.Getenv(m.Binary.OverrideEnv); b != "" {
		args := m.Binary.Args
		if m.Binary.OverrideArgs != nil {
			args = *m.Binary.OverrideArgs
		}
		return append([]string{b}, args...), nil
	}
	if exe, err := os.Executable(); err == nil {
		p := filepath.Join(filepath.Dir(exe), m.Binary.InstallDir, filepath.FromSlash(m.Binary.Path))
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			return append([]string{p}, m.Binary.Args...), nil
		}
	}
	return nil, fmt.Errorf("%s %s is not installed for galopin: run 'galopin engine install %s', or the install line with '--engine %s'; a %s elsewhere is used only if you set %s",
		m.DisplayName, enginePins[m.Pin](), m.ID, m.ID, m.DisplayName, m.Binary.OverrideEnv)
}

// overrideWarning is non-empty when the engine comes from the override, and says so.
func (m *engineManifest) overrideWarning() string {
	if b := os.Getenv(m.Binary.OverrideEnv); b != "" {
		return fmt.Sprintf("WARNING: running %s from %s=%s, not the verified pinned copy galopin installs. It is not checked by galopin and may behave differently (permissions, modes, protocol).", m.DisplayName, m.Binary.OverrideEnv, b)
	}
	return ""
}
