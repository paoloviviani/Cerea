package main

// Mistral Vibe as a supported engine: galopin runs `vibe-acp` through its ACP
// backend with a Vibe home it writes, never the user's ~/.vibe.
//
//	<state dir>/vibe/                 VIBE_HOME of the supervised vibe-acp
//	  config.toml                     galopin's provider, the gateway's models,
//	                                  telemetry off, the tool-permission floor
//	  logs/session/                   Vibe's own session store (galopin's, not shared)
//	  trusted_folders.toml            Vibe's own, left empty: no repository is trusted
//
// Everything Vibe reads that could change what it does (its config, its trust
// list, its API key) is galopin's; a repository's own .vibe/ is never loaded
// because no folder is trusted (see vibeFloorTOML).

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	"galopin/internal/policy"
	"galopin/packaging"
)

const (
	engineVibe = "vibe"

	// backendVibe is run's internal backend kind for a Vibe machine.
	backendVibe = "vibe"

	// vibeProviderName is Vibe's provider id for galopin's proxy.
	vibeProviderName = "galopin"

	// Vibe's agent modes. ask asks before every effectful tool call; the others skip asks
	// (accept-edits: file edits, auto-approve: everything, smart-approve: its own classifier's
	// judgement) and are hidden (acp Config.HiddenModes).
	vibeModeAsk = "ask"
)

// vibeHiddenModes are Vibe's modes that stop asking.
var vibeHiddenModes = []string{"accept-edits", "auto-approve", "smart-approve"}

// vibeAskUserTool is the config key of galopin's ask_user MCP tool (Vibe 3.1.3 reads the
// tool's name under its server's, joined with an underscore).
const vibeAskUserTool = "galopin_ask_user"

// vibeHomeFor is the supervised vibe-acp's VIBE_HOME, beside the credentials.
func vibeHomeFor(credsPath string) string {
	return filepath.Join(filepath.Dir(credsPath), "vibe")
}

// vibeMinContext is the smallest context window Vibe 3.x accepts for a model.
const vibeMinContext = 13334

// vibeModel is one entry of the generated models list.
type vibeModel struct {
	ID      string
	Display string
	Context int
	Images  bool
	// Reasoning is the gateway's "reasoning" feature: the model takes a thinking effort.
	Reasoning bool
}

// vibeEfforts are the levels a reasoning model offers Cerea, the same three opencode's
// variants have. The models carry no thinking_levels in the config: a model whose levels
// are listed and include off gets reasoning_effort "none" sent for off (checked against
// Vibe 3.1.3), while one without the list sends nothing for off, which is what no choice
// means here (as for opencode).
var vibeEfforts = []string{"low", "medium", "high"}

// vibeEffortDefault is the Vibe thinking level that stands for "the model's default".
const vibeEffortDefault = "off"

// vibeEffortsFile is galopin's record, in the Vibe home, of which models offer which
// efforts (Vibe reports levels for the model a session is on only).
const vibeEffortsFile = "galopin-efforts.json"

// vibeModels turns the gateway catalogue into Vibe's models (chat models only, sorted
// by id so the file is stable).
func vibeModels(models []gatewayModel) []vibeModel {
	var out []vibeModel
	seen := map[string]bool{}
	for _, m := range models {
		if m.ID == "" || (m.Kind != "" && m.Kind != "chat") || seen[m.ID] {
			continue
		}
		seen[m.ID] = true
		ctx := m.ContextWindow
		if ctx <= 0 {
			ctx = defaultContextWindow
		}
		// Vibe refuses to open a session on a model whose window is smaller than this
		// (its prompt and tool schemas alone need it): a tiny model is listed with the
		// floor rather than taking every session down.
		ctx = max(ctx, vibeMinContext)
		images := false
		for _, in := range m.InputModalities {
			if in == "image" {
				images = true
			}
		}
		out = append(out, vibeModel{ID: m.ID, Display: m.DisplayName, Context: ctx, Images: images, Reasoning: hasFeature(m.SupportedFeatures, "reasoning")})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// tomlString quotes s as a TOML basic string.
func tomlString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20 || r == 0x7f:
			fmt.Fprintf(&b, `\u%04X`, r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func tomlStrings(ss []string) string {
	q := make([]string, len(ss))
	for i, s := range ss {
		q[i] = tomlString(s)
	}
	return "[" + strings.Join(q, ", ") + "]"
}

// vibeFloorTOML is the tool-permission half of galopin's fixed floor, in Vibe's own
// config (the other half is galopin's decision on every ask, and the hidden modes):
//
//   - every tool that can reach files or the shell asks: read_file and grep are
//     "always" in Vibe by default inside the working directory, the shell has an
//     allowlist of read-only commands that run unasked; here they all go through
//     galopin's decision (protected paths, secrets, the machine's deny list);
//   - outside_workdir = "ask": a path outside the workspace is an ask, never an
//     automatic refusal Vibe decides on its own and galopin never sees;
//   - enable_auto_approve = false: Vibe itself refuses its auto-approve mode and
//     the --yolo flag, whatever asks for it;
//   - no catalogue, connector, update or telemetry traffic: nothing but the gateway.
func vibeFloorTOML() string {
	return strings.Join([]string{
		"enable_telemetry = false",
		"enable_update_checks = false",
		"enable_auto_update = false",
		"enable_auto_approve = false",
		"enable_connectors = false",
		"experimental_enable_model_catalog = false",
		// Vibe seeds the shell allowlist with its read-only commands once, keyed by this
		// id; marking it applied keeps the allowlist below as written (find is still
		// added by another migration; Vibe refuses its -exec and -delete).
		`applied_migrations = ["bash_read_only_defaults_v1"]`,
		`outside_workdir = "ask"`,
		`default_agent = "` + vibeModeAsk + `"`,
		"",
		"[tools.bash]",
		`permission = "ask"`,
		"allowlist = []",
		"",
		"[tools.read_file]",
		`permission = "ask"`,
		"",
		// galopin's own question tool, an MCP tool (Vibe calls it mcp_galopin.ask_user from
		// a run_typescript program): the person's answer is the interaction, so Vibe does
		// not ask first. Every other galopin tool keeps Vibe's ask and then galopin's own
		// gates.
		"[tools." + vibeAskUserTool + "]",
		`permission = "always"`,
		"",
	}, "\n")
}

// vibeConfigTOML renders galopin's config.toml for the proxy at shimAddr. The proxy
// secret rides as an Authorization header (no key variable: Vibe asks for none), so
// the one file, in galopin's own directory, is all Vibe needs and nothing secret is
// in its environment (a command Vibe runs inherits that).
func vibeConfigTOML(shimAddr, secret string, models []vibeModel) string {
	if len(models) == 0 {
		models = []vibeModel{{ID: placeholderModelID, Context: defaultContextWindow}}
	}
	var b strings.Builder
	b.WriteString("# Written by galopin (enroll / run / models refresh); edits are overwritten.\n")
	b.WriteString("active_model = " + tomlString(models[0].ID) + "\n")
	ids := make([]string, len(models))
	for i, m := range models {
		ids[i] = m.ID
	}
	// Only the gateway's models: Vibe's own default Mistral models would go to
	// api.mistral.ai directly, around the gateway's billing and privacy rules.
	b.WriteString("allowed_models = " + tomlStrings(ids) + "\n")
	b.WriteString(vibeFloorTOML())
	b.WriteString("[[providers]]\n")
	b.WriteString("name = " + tomlString(vibeProviderName) + "\n")
	b.WriteString("api_base = " + tomlString("http://"+shimAddr+"/v1") + "\n")
	b.WriteString("api_style = \"openai\"\n")
	b.WriteString("extra_headers = { Authorization = " + tomlString("Bearer "+secret) + " }\n")
	for _, m := range models {
		b.WriteString("\n[[models]]\n")
		b.WriteString("name = " + tomlString(m.ID) + "\n")
		b.WriteString("provider = " + tomlString(vibeProviderName) + "\n")
		b.WriteString("alias = " + tomlString(m.ID) + "\n")
		if m.Display != "" {
			b.WriteString("display_name = " + tomlString(m.Display) + "\n")
		}
		b.WriteString("max_context_length = " + strconv.Itoa(m.Context) + "\n")
		if m.Images {
			b.WriteString("supports_images = true\n")
		}
	}
	return b.String()
}

// writeVibeEngineConfig writes (or rewrites) the supervised Vibe's home under home from
// the credentials' proxy and the discovered models. trusted_folders.toml is written
// empty only when absent: Vibe's own file, which must never list a folder (galopin
// does not answer trust prompts, and rewrites nothing it did not write).
func writeVibeEngineConfig(home string, creds *credentials, models []gatewayModel) error {
	if creds.ShimPort == 0 || creds.ShimSecret == "" {
		return fmt.Errorf("the credential file records no proxy port or secret: re-run 'galopin enroll'")
	}
	for _, d := range []string{"", "logs"} {
		if err := os.MkdirAll(filepath.Join(home, d), 0o700); err != nil {
			return err
		}
	}
	vm := vibeModels(models)
	body := vibeConfigTOML(fmt.Sprintf("127.0.0.1:%d", creds.ShimPort), creds.ShimSecret, vm)
	if err := writeFileAtomic(filepath.Join(home, "config.toml"), []byte(body), 0o600); err != nil {
		return fmt.Errorf("writing Vibe config: %w", err)
	}
	efforts := map[string][]string{}
	for _, m := range vm {
		if m.Reasoning {
			efforts[m.ID] = vibeEfforts
		}
	}
	eb, _ := json.Marshal(efforts)
	if err := writeFileAtomic(filepath.Join(home, vibeEffortsFile), eb, 0o600); err != nil {
		return fmt.Errorf("writing Vibe efforts: %w", err)
	}
	return resetVibeTrust(home)
}

// resetVibeTrust makes the trust list empty: a folder that got trusted some way
// (a prompt Vibe answered itself, a copied file) would load that repository's own
// .vibe/ config, which could loosen the floor.
func resetVibeTrust(home string) error {
	return writeFileAtomic(filepath.Join(home, "trusted_folders.toml"), []byte("trusted = []\nuntrusted = []\n"), 0o600)
}

// readVibeEfforts reads galopin's model -> efforts record (empty when absent).
func readVibeEfforts(home string) map[string][]string {
	out := map[string][]string{}
	if b, err := os.ReadFile(filepath.Join(home, vibeEffortsFile)); err == nil {
		_ = json.Unmarshal(b, &out)
	}
	return out
}

// readVibeModels reads model id -> context window back from galopin's config.toml
// (an absent or unreadable file is no models); the diff `models refresh` prints and
// the context meter use it.
func readVibeModels(path string) (map[string]int, error) {
	body, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	out := map[string]int{}
	var name string
	for _, line := range strings.Split(string(body), "\n") {
		line = strings.TrimSpace(line)
		switch {
		case line == "[[models]]":
			name = ""
		case strings.HasPrefix(line, "name = "):
			name, _ = strconv.Unquote(strings.TrimPrefix(line, "name = "))
		case strings.HasPrefix(line, "max_context_length = ") && name != "":
			if n, err := strconv.Atoi(strings.TrimPrefix(line, "max_context_length = ")); err == nil {
				out[name] = n
			}
		}
	}
	return out, nil
}

// vibeConfigEntry is one [[models]] block of the Vibe home's config.toml, as
// writeVibeEngineConfig writes them.
type vibeConfigEntry struct {
	alias    string // the id Vibe selects the model by
	provider string // the provider the model is reached through
	label    string // display_name, empty when there is none
	context  int
	images   bool
}

// vibeConfigEntries parses the [[models]] blocks of the Vibe home's config.toml, and
// the active_model line that names the active one (read outside the blocks, where the
// writer puts it). Read back from the file, so it is what Vibe itself was given. An
// absent or unreadable file is no entries.
func vibeConfigEntries(home string) (entries []vibeConfigEntry, active string) {
	body, err := os.ReadFile(filepath.Join(home, "config.toml"))
	if err != nil {
		return nil, ""
	}
	var cur *vibeConfigEntry
	flush := func() {
		if cur != nil && cur.alias != "" {
			entries = append(entries, *cur)
		}
		cur = nil
	}
	for _, line := range strings.Split(string(body), "\n") {
		line = strings.TrimSpace(line)
		if line == "[[models]]" {
			flush()
			cur = &vibeConfigEntry{}
			continue
		}
		if strings.HasPrefix(line, "active_model = ") && cur == nil {
			active, _ = strconv.Unquote(strings.TrimPrefix(line, "active_model = "))
			continue
		}
		if cur == nil {
			continue
		}
		switch {
		case strings.HasPrefix(line, "alias = "):
			cur.alias, _ = strconv.Unquote(strings.TrimPrefix(line, "alias = "))
		case strings.HasPrefix(line, "provider = "):
			cur.provider, _ = strconv.Unquote(strings.TrimPrefix(line, "provider = "))
		case strings.HasPrefix(line, "display_name = "):
			cur.label, _ = strconv.Unquote(strings.TrimPrefix(line, "display_name = "))
		case strings.HasPrefix(line, "max_context_length = "):
			cur.context, _ = strconv.Atoi(strings.TrimPrefix(line, "max_context_length = "))
		case line == "supports_images = true":
			cur.images = true
		}
	}
	flush()
	return entries, active
}

// vibeConfiguredModels is the model list galopin wrote into the Vibe home's config.toml
// ([[models]] blocks, as writeVibeEngineConfig writes them): the id is the alias Vibe
// selects a model by, the label its display name (the id when there is none). The
// active model is the one the config names first. An absent or unreadable file is no
// models. The provider line is not used here: which of these are gateway models is
// vibeModelProvider's call, per model.
func vibeConfiguredModels(home string) []backend.Model {
	entries, active := vibeConfigEntries(home)
	out := make([]backend.Model, 0, len(entries))
	for _, e := range entries {
		label := e.label
		if label == "" {
			label = e.alias
		}
		out = append(out, backend.Model{
			ID:            e.alias,
			Label:         label,
			ContextWindow: e.context,
			Images:        e.images,
			IsDefault:     e.alias == active,
		})
	}
	return out
}

// vibeModelProvider is the ACP backend's ModelProvider for Vibe: the gateway provider
// id for a model whose [[models]] entry in galopin's config.toml names galopin's proxy
// as its provider, "" for any other — a model under another provider is local, not a
// gateway model, and the free-model gate refuses it. This asks which provider to stamp,
// not whether an id is already a gateway model (policy.IsGatewayModel); keep it reading
// the config file. The file is read on every call, so a `models refresh` that rewrote it
// counts without a restart.
func vibeModelProvider(home string) func(modelID string) string {
	return func(modelID string) string {
		entries, _ := vibeConfigEntries(home)
		for _, e := range entries {
			if e.alias == modelID && e.provider == vibeProviderName {
				return policy.GatewayProviderID
			}
		}
		return ""
	}
}

// vibeStripPrefixes are the inherited environment variables that would hand Vibe
// another provider's credentials or configuration (VIBE_* variables override its
// config file, so they go too); the engine's provider is galopin's proxy.
var vibeStripPrefixes = []string{
	"VIBE_", "MISTRAL_", "OPENAI_", "ANTHROPIC_", "AZURE_OPENAI_", "GEMINI_", "GOOGLE_API_KEY",
	"OLLAMA_", "OPENROUTER_", "XAI_", "GROQ_", "DEEPSEEK_", "CEREBRAS_", "LITELLM_",
}

// vibeEnv is the supervised Vibe's environment: the caller's, with every provider
// credential and VIBE_* setting removed, and its home set to galopin's. The
// loopback proxy is exempt from any HTTP proxy the machine configures.
func vibeEnv(home string, base []string) []string {
	out := make([]string, 0, len(base)+4)
	noProxy := "127.0.0.1,localhost"
	for _, kv := range base {
		name, val, _ := strings.Cut(kv, "=")
		if (name == "NO_PROXY" || name == "no_proxy") && val != "" {
			noProxy = val + "," + noProxy
		}
		strip := false
		for _, p := range vibeStripPrefixes {
			if strings.HasPrefix(name, p) {
				strip = true
				break
			}
		}
		if !strip {
			out = append(out, kv)
		}
	}
	return append(out,
		"VIBE_HOME="+home,
		"NO_PROXY="+noProxy,
		"no_proxy="+noProxy,
		"PYTHONUNBUFFERED=1",
		"PYTHONDONTWRITEBYTECODE=1",
	)
}

// vibeEnvOverride names the one way to run a Vibe other than the verified copy: the
// path of a vibe-acp executable.
const vibeEnvOverride = "GALOPIN_VIBE_BIN"

// vibeInstallDirName is where the install line puts the pinned Vibe, beside galopin and in
// a directory of galopin's own: it never replaces a Vibe the user installed (uv tool,
// pipx). The directory holds a Python environment, venv/.
const vibeInstallDirName = "galopin-vibe"

// vibeCommand is the argv galopin runs: the pinned, hash-verified copy the install line
// put in galopin's own directory. A vibe-acp from PATH is not used, whatever it is. An
// override is possible only by setting GALOPIN_VIBE_BIN, which `run` logs loudly.
func vibeCommand() ([]string, error) {
	if b := os.Getenv(vibeEnvOverride); b != "" {
		return []string{b}, nil
	}
	if exe, err := os.Executable(); err == nil {
		py := filepath.Join(filepath.Dir(exe), vibeInstallDirName, "venv", "bin", "python")
		if fi, err := os.Stat(py); err == nil && !fi.IsDir() {
			// -m, not the venv's vibe-acp script: the script's shebang names the path
			// the venv was built at, and the installer builds it in a staging directory.
			return []string{py, "-m", "vibe.acp.entrypoint"}, nil
		}
	}
	return nil, fmt.Errorf("Mistral Vibe %s is not installed for galopin: run the install line with '--engine vibe' (curl ... | sh -s -- --engine vibe); a Vibe elsewhere is used only if you set %s", packaging.VibeVersion(), vibeEnvOverride)
}

// vibeOverrideWarning is non-empty when Vibe comes from the override, and says so.
func vibeOverrideWarning() string {
	if b := os.Getenv(vibeEnvOverride); b != "" {
		return fmt.Sprintf("WARNING: running Vibe from %s=%s, not the verified pinned copy galopin installs. It is not checked by galopin and may behave differently (permissions, modes, protocol).", vibeEnvOverride, b)
	}
	return ""
}

// vibeInstalledNote says whether Vibe is there.
func vibeInstalledNote() string {
	cmd, err := vibeCommand()
	if err != nil {
		return "warning: " + err.Error()
	}
	return "Mistral Vibe found at " + cmd[0] + "."
}

// startVibeBackend starts the ACP backend over `vibe-acp` with galopin's home and the
// session guards (the hidden modes).
func startVibeBackend(ctx context.Context, opts *runOptions, credsPath, stateDir string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) (runningBackend, error) {
	cmd, err := vibeCommand()
	if err != nil {
		return nil, err
	}
	if w := vibeOverrideWarning(); w != "" {
		logf("%s", w)
	}
	home := vibeHomeFor(credsPath)
	if _, err := os.Stat(filepath.Join(home, "config.toml")); err != nil {
		return nil, fmt.Errorf("galopin's Vibe config is missing under %s: re-run 'galopin enroll --engine vibe'", home)
	}
	removeVibeInstructions(home, logf)
	// Whatever else happened to the trust list, no folder is trusted for this run.
	if err := resetVibeTrust(home); err != nil {
		return nil, err
	}
	efforts := readVibeEfforts(home)
	acpBackend := backendacp.New(backendacp.Config{
		Command:        cmd,
		Env:            vibeEnv(home, os.Environ()),
		StartupTimeout: 90 * time.Second,
		Tools:          pol.AgentToolsAllowed(),
		Protect:        protect,
		HiddenModes:    vibeHiddenModes,
		ForceMode:      vibeModeAsk,
		// Vibe advertises /compact in available_commands_update (3.1.3): it summarises the
		// session's history and replaces it, as a turn whose answer is a tool call card.
		CompactCommand: "/compact",
		// Vibe's "thinking" session option takes the level (3.1.3); the levels each model
		// offers are galopin's own record, written with the config.
		Efforts: true, EffortDefault: vibeEffortDefault,
		// Vibe takes an HTTP MCP server in session/new but does not say so in initialize
		// (no mcpCapabilities): galopin's tools, ask_user among them, are offered to it.
		MCPHTTP: true,
		// Vibe's own rewind (_rewind/to), fork (session/fork) and subagent reports over ACP
		// (3.1.3; see internal/backend/acp/rewind.go).
		Rewind: true, Fork: true, Subagents: true,
		ModelEfforts: func() map[string][]string { return efforts },
		Models:       func() []backend.Model { return vibeConfiguredModels(home) },
		// Only a model whose config.toml entry names galopin's proxy as its provider
		// is a gateway model; one under any other provider is local, and the
		// free-model gate refuses it (engine list and session-reported models alike).
		ModelProvider: vibeModelProvider(home),
		BeforeSession: vibeBeforeSession(home, pol.ProjectConfigAllowed(), protect, logf),
		AfterSession:  func() { removeVibeInstructions(home, logf) },
		// /reload re-reads the instructions file, which only holds a workspace\'s text while
		// that workspace\'s session opens.
		HiddenCommands: []string{"reload"},
		Logf:           func(format string, args ...any) { logf(format, args...) },
	})
	if err := acpBackend.Start(ctx); err != nil {
		return nil, fmt.Errorf("starting Vibe: %w", err)
	}
	return acpBackend, nil
}

// vibeModelsDiffFromFile compares a previous model list with the new one.
func vibeModelsDiff(old map[string]int, now []vibeModel) *modelsDiff {
	gm := make([]gooseModel, len(now))
	for i, m := range now {
		gm[i] = gooseModel{ID: m.ID, Context: m.Context}
	}
	return diffModelIDs(old, gm)
}
