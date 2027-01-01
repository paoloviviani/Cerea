package main

// Mistral Vibe as a supported engine: galopin runs `vibe-acp` through its ACP
// backend with a Vibe home it writes, never the user's ~/.vibe.
//
//	<state dir>/vibe/                 VIBE_HOME of the supervised vibe-acp
//	  config.toml                     galopin's provider, the gateway's models,
//	                                  telemetry off, the tool-permission floor
//	  (sessions are the user's own store, see carry.go)
//	  trusted_folders.toml            Vibe's own, left empty: no repository is trusted
//
// Everything Vibe reads that could change what it does (its config, its trust
// list, its API key) is galopin's; a repository's own .vibe/ is never loaded
// because no folder is trusted (see vibeFloorTOML).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"galopin/internal/backend"
	"galopin/internal/policy"
)

const (
	engineVibe = "vibe"

	// backendVibe is run's internal backend kind for a Vibe machine.
	backendVibe = "vibe"
)

// Vibe's manifest is engines/vibe.json (C314): its modes (ask asks before every effectful
// tool call; accept-edits skips asks for file edits, auto-approve for everything,
// smart-approve by its own classifier's judgement, so those three are hidden), its strip
// list, its pin and its wiring live there. The Vibe-private code stays here: the trust
// list, the effort record, the AGENTS.md hand-over and the config.toml readers.
var (
	vibeManifest       = manifestEngine("vibe")
	vibeModeAsk        = vibeManifest.Modes.Safe
	vibeHiddenModes    = vibeManifest.Modes.Hidden
	vibeEnvOverride    = vibeManifest.Binary.OverrideEnv
	vibeInstallDirName = vibeManifest.Binary.InstallDir
	vibeProviderName   = vibeManifest.Wiring.ProviderID
	vibeMinContext     = vibeManifest.MinContext
	// vibeEfforts are the levels Vibe's thinking option can be set to for galopin's
	// models (see below).
	vibeEfforts = []string{"low", "medium", "high", "max"}
)

// vibeAskUserTool is the config key of galopin's ask_user MCP tool (Vibe 3.2.9 reads the
// tool's name under its server's, joined with an underscore).
const vibeAskUserTool = "galopin_ask_user"

// vibeShowUserTool is show_user's. Like ask_user it changes nothing and never asks, on any
// permission step: galopin itself refuses a secret file or one outside the workspace.
const vibeShowUserTool = "galopin_show_user"

// vibeHomeFor is the supervised vibe-acp's VIBE_HOME, beside the credentials.
func vibeHomeFor(credsPath string) string { return vibeManifest.homeFor(credsPath) }

// vibeMistralModel is one of Vibe's own built-in Mistral models, added to galopin's Vibe
// config when the machine kept the engine's own providers (policy.AllowEngineProviders,
// `enroll --allow-opencode-provider`). The fields of Large 4 and Medium 3.5 are Vibe's own
// (vibe/core/config/vibe_schema.py); Mistral 5 Flash and Nano are Mistral's API names, which
// Vibe 3.2.9 knows. Every display name says the model is on the user's own account. Its defaults (DEFAULT_MODELS) now hold only Mistral
// Large 4: Medium 3.5 was dropped from them in 3.2, because Free and Pro plans no longer
// include it, and galopin keeps listing it for plans that have it. Large 4's prices are not
// written here: Vibe merges its defaults into the config by alias, so it has them under that alias;
// galopin does not track the cost. Vibe's other built-in provider,
// llamacpp, has no default model and is not added. They sit under the provider
// "mistral", not galopin's, so they are never stamped as gateway models: the deployment
// neither bills nor tracks them (ADR 0089, 0125, 0158).
type vibeMistralModel struct {
	Name      string // the Mistral API model name
	Alias     string // the id Vibe (and Cerea) selects it by
	Display   string
	Context   int
	Threshold int // auto_compact_threshold, 0 for Vibe's default for the window
	Levels    []string
	Thinking  string // the level it starts on
	Images    bool
	// Temperature is a number, "" when it is left to Mistral.
	Temperature string
}

// vibeMistralProvider is the provider the models above are reached through. The user signs
// in with Vibe itself (`vibe --setup`): galopin has no login. Vibe 3.2.9 resolves the key
// from the process environment, else the .env in its VIBE_HOME (loaded into os.environ),
// else the OS keyring (service ai.mistral.vibe), which it reads without putting the key in
// os.environ. Its newer account sign-in is one entry of the same keyring (service
// ai.mistral.vibe.oidc), shared by every VIBE_HOME on macOS and Linux. Vibe's shell tool hands os.environ to every command, so galopin never puts the
// key there: MISTRAL_ is always stripped from the child's environment, the supervised
// Vibe's VIBE_HOME is galopin's (no user .env), and only the keyring remains, or on a Linux
// computer without one the backend galopin puts in its place (vibe_signin.go).
const vibeMistralProvider = "mistral"

// vibeMistralKeyVar is the variable Vibe stores the key under.
const vibeMistralKeyVar = "MISTRAL_API_KEY"

// vibeUsualMistralModels is what is listed when the account's own list cannot be read
// (vibe_own_models.go), and the ids these four keep when it can.
// The two Mistral 5 models are listed under aliases of their own, so that a gateway model
// added later under their name never takes a stored session's choice over (one bills the
// gateway, the other the user's account). No threshold: Vibe's default for a window of
// 1048576 is 256000 tokens. Vibe leaves their temperature to Mistral.
var vibeUsualMistralModels = []vibeMistralModel{
	{Name: "mistral-large-4-0", Alias: "mistral-large-4-0", Display: "Mistral Large 4 (your Mistral account)", Context: 1048576, Threshold: 400000, Levels: []string{"low", "medium", "high"}, Thinking: "high", Images: true},
	{Name: "mistral-vibe-cli-latest", Alias: "mistral-medium-3.5", Display: "Mistral Medium 3.5 (your Mistral account)", Context: 262144, Levels: []string{"off", "high"}, Thinking: "high", Images: true},
	{Name: "mistral-5-flash", Alias: vibeOwnAliasPrefix + "mistral-5-flash", Display: "Mistral 5 Flash (your Mistral account)", Context: 1048576, Levels: []string{"low", "high", "max"}, Thinking: "high", Images: true},
	{Name: "mistral-5-nano", Alias: vibeOwnAliasPrefix + "mistral-5-nano", Display: "Mistral 5 Nano (your Mistral account)", Context: 1048576, Levels: []string{"low", "high", "max"}, Thinking: "high", Images: true},
}

// vibeOwnAliasPrefix starts the alias of a model on the user's own account.
const vibeOwnAliasPrefix = "own-account-"

// withVibeMistral is the template tweak that keeps Vibe's own Mistral models (and the
// provider block restating Vibe's built-in "mistral" provider, which Vibe has anyway).
// webSearch leaves Vibe's web_search on: it spends on the user's own Mistral account,
// so it goes with their own providers (policy.VibeSearchAllowed).
// A Mistral model whose alias a gateway model already has is listed under
// "own-account-<alias>": Vibe refuses duplicate aliases, and the gateway's model keeps
// its id. allowed_models lists model NAMES
// (vibe_schema.py _matches_allowed matches the name, not the alias); for a gateway model
// the name and the alias are the same.
func withVibeMistral(own vibeOwnList, webSearch bool) func(*engineTemplateData) {
	return func(d *engineTemplateData) {
		own := own.beside(d.ModelIDs)
		d.AllowedIDs = append([]string(nil), d.ModelIDs...)
		allow := func(name string) {
			if !slices.Contains(d.AllowedIDs, name) {
				d.AllowedIDs = append(d.AllowedIDs, name)
			}
		}
		if own.mistral {
			d.OwnProviders, d.WebSearch, d.MistralModels = true, webSearch, own.models
			for _, m := range own.models {
				allow(m.Name)
			}
		}
		d.UserProviders, d.UserModels = own.providers, own.user
		for _, m := range own.user {
			allow(m.Name)
		}
	}
}

// withVibeSkills lets Vibe see the user's own skills, which its private home does not
// hold. ~/.agents/skills is first so that it keeps winning a duplicate name. Vibe skips a
// folder that does not exist.
func withVibeSkills() func(*engineTemplateData) {
	return func(d *engineTemplateData) {
		user, err := os.UserHomeDir()
		if err != nil || user == "" {
			return
		}
		for _, dir := range []string{filepath.Join(user, ".agents"), filepath.Join(user, ".claude"), userVibeHome()} {
			if abs, err := filepath.Abs(filepath.Join(dir, "skills")); err == nil {
				d.SkillPaths = append(d.SkillPaths, abs)
			}
		}
	}
}

func withVibeSessions(home string) func(*engineTemplateData) {
	return func(d *engineTemplateData) { d.SessionDir = vibeSessionStore(home) }
}

// userVibeShellTools says the user's Vibe config turns on the shell tools that
// leave a command running after its turn, which galopin cannot see.
func userVibeShellTools() bool {
	body, _ := os.ReadFile(filepath.Join(userVibeHome(), "config.toml"))
	return vibeShellToolsOn.Match(body)
}

// pinVibeSessions makes an existing config.toml name the session store: a config
// a skipped model refresh left may predate it.
func pinVibeSessions(home string) error {
	path := filepath.Join(home, "config.toml")
	body, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	out := vibeSessionLine.ReplaceAllString(string(body), "")
	line := ""
	if dir := vibeSessionStore(home); dir != "" {
		line = "save_dir = " + tomlString(dir)
	}
	// Vibe writes its config back with a table, which may be declared only once.
	if head := vibeLoggingTable.FindStringIndex(out); head != nil {
		table, rest := out[head[1]:], ""
		if next := tomlTable.FindStringIndex(table); next != nil {
			table, rest = table[:next[0]], table[next[0]:]
		}
		if line != "" {
			line += "\n"
		}
		out = out[:head[1]] + line + vibeSaveLine.ReplaceAllString(table, "") + rest
	} else if line != "" {
		// Before the first table: a key after one would belong to it.
		line = "session_logging = { " + line + " }\n"
		if loc := tomlTable.FindStringIndex(out); loc != nil {
			out = out[:loc[0]] + line + out[loc[0]:]
		} else {
			out += line
		}
	}
	if out == string(body) {
		return nil
	}
	return writeFileAtomic(path, []byte(out), 0o600)
}

// vibeModel is one entry of the generated models list.
type vibeModel struct {
	ID      string
	Display string
	Context int
	Images  bool
	// Efforts are the thinking levels the model offers (effortLevels).
	Efforts []string
}

// A reasoning model offers Cerea its levels (effortLevels) limited to vibeEfforts
// (above): for a model without thinking_levels, Vibe 3.2.9's ACP option lists only
// off, low, medium, high and max, and effortTarget pushes nothing for a level the
// option lacks. The models carry no thinking_levels in the config on purpose: with
// the list, Vibe always sends one of the levels, which overrides the gateway's
// default effort, while without it off sends nothing, which is what no choice means
// here (as for opencode).

// vibeEffortDefault is the Vibe thinking level that stands for "the model's default".
const vibeEffortDefault = "off"

// vibeEffortsFile is galopin's record, in the Vibe home, of which models offer which
// efforts (Vibe reports levels for the model a session is on only).
const vibeEffortsFile = "galopin-efforts.json"

// vibeSessionEffortsFile is galopin's record, in the Vibe home, of the effort chosen for
// each session (Vibe keeps none per session).
const vibeSessionEffortsFile = "galopin-session-efforts.json"

// vibeModels turns the gateway catalogue into Vibe's models (chat models only, sorted
// by id so the file is stable; a window under Vibe's floor is raised to it, because Vibe
// refuses to open a session on a smaller one).
func vibeModels(models []gatewayModel) []vibeModel {
	var out []vibeModel
	for _, m := range vibeManifest.engineModels(models) {
		out = append(out, vibeModel{ID: m.ID, Display: m.Display, Context: m.Context, Images: m.Images, Efforts: m.Efforts})
	}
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

// vibeConfigTOML renders galopin's config.toml for the proxy at shimAddr. The proxy
// secret rides as an Authorization header (no key variable: Vibe asks for none), so
// the one file, in galopin's own directory, is all Vibe needs and nothing secret is
// in its environment (a command Vibe runs inherits that).
func vibeConfigTOML(shimAddr, secret string, models []vibeModel, tweaks ...func(*engineTemplateData)) string {
	em := make([]engineModel, len(models))
	for i, m := range models {
		em[i] = engineModel{ID: m.ID, Display: m.Display, Context: m.Context, Images: m.Images}
	}
	data := vibeManifest.templateData(shimAddr, secret, em, false)
	for _, tweak := range tweaks {
		tweak(&data)
	}
	b, err := vibeManifest.renderFile(vibeManifest.fileFor("config.toml"), data)
	if err != nil {
		panic(err) // the embedded template is checked by tests
	}
	return string(b)
}

// writeVibeEngineConfig writes (or rewrites) the supervised Vibe's home under home from
// the credentials' proxy and the discovered models; engineProviders (the machine's
// policy.AllowEngineProviders) keeps Vibe's own Mistral provider and models. It writes
// config.toml and galopin's own records only. trusted_folders.toml is written
// empty only when absent: Vibe's own file, which must never list a folder (galopin
// does not answer trust prompts, and rewrites nothing it did not write).
func writeVibeEngineConfig(home string, creds *credentials, models []gatewayModel) error {
	return writeVibeEngineConfigWith(home, creds, models, vibeOwnList{}, false)
}

// writeVibeEngineConfigWith is writeVibeEngineConfig for a machine whose policy may
// keep Vibe's own providers, with the models in own, and with them web_search (webSearch, ignored without them).
func writeVibeEngineConfigWith(home string, creds *credentials, models []gatewayModel, own vibeOwnList, webSearch bool) error {
	if err := vibeManifest.writeConfig(home, creds, models, withVibeMistral(own, webSearch), withVibeSkills(), withVibeSessions(home)); err != nil {
		return err
	}
	return writeVibeExtras(home, vibeModels(models), own)
}

// writeVibeExtras is the Vibe-private half of the config write: the model -> efforts
// record and the empty trust list.
func writeVibeExtras(home string, vm []vibeModel, own vibeOwnList) error {
	efforts := map[string][]string{}
	ids := make([]string, len(vm))
	for i, m := range vm {
		ids[i] = m.ID
	}
	own = own.beside(ids)
	if own.mistral {
		for _, m := range own.models {
			vm = append(vm, vibeModel{ID: m.Alias, Efforts: m.Levels})
		}
	}
	for _, m := range own.user {
		vm = append(vm, vibeModel{ID: m.Alias, Efforts: m.Levels})
	}
	for _, m := range vm {
		var levels []string
		for _, level := range m.Efforts {
			if slices.Contains(vibeEfforts, level) {
				levels = append(levels, level)
			}
		}
		// A model with nothing left is not recorded: it offers no effort choice.
		if len(levels) > 0 {
			efforts[m.ID] = levels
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

// disableVibeSearch turns web_search off in an existing config.toml. `run` calls it when
// the policy says off, so a skipped or failed model refresh never leaves it on.
func disableVibeSearch(home string) error {
	path := filepath.Join(home, "config.toml")
	body, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	out := strings.Replace(string(body), "[tools.web_search]\npermission = \"ask\"", "[tools.web_search]\npermission = \"never\"", 1)
	if out == string(body) {
		return nil
	}
	return writeFileAtomic(path, []byte(out), 0o600)
}

// dropVibeMistral takes the user's own Mistral models and the web search out of an existing
// config.toml: `run` calls it when there is no sign-in, for a config a failed model refresh
// left as it was. allowed_models goes too, or Vibe would add its own defaults back.
func dropVibeMistral(home string) error {
	if err := disableVibeSearch(home); err != nil {
		return err
	}
	path := filepath.Join(home, "config.toml")
	body, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	const table = "\n[[models]]\n"
	parts := strings.Split(string(body), table)
	kept := parts[:1]
	var names []string
	for _, p := range parts[1:] {
		if strings.Contains(p, "\nprovider = "+tomlString(vibeMistralProvider)+"\n") {
			continue
		}
		kept = append(kept, p)
		if m := vibeModelName.FindStringSubmatch(p); m != nil {
			names = append(names, m[1])
		}
	}
	if len(kept) == len(parts) {
		return nil
	}
	out := vibeAllowed.ReplaceAllLiteralString(strings.Join(kept, table), "allowed_models = ["+strings.Join(names, ", ")+"]")
	return writeFileAtomic(path, []byte(out), 0o600)
}

var (
	vibeModelName = regexp.MustCompile(`(?m)^name = (.*)$`)
	vibeAllowed   = regexp.MustCompile(`(?m)^allowed_models = .*$`)

	tomlTable        = regexp.MustCompile(`(?m)^\s*\[`)
	vibeShellTools   = regexp.MustCompile(`(?m)^[ \t]*managed_shell_tools_enabled[ \t]*=.*\n?`)
	vibeShellToolsOn = regexp.MustCompile(`(?m)^[ \t]*managed_shell_tools_enabled[ \t]*=[ \t]*true`)
	vibeSessionLine  = regexp.MustCompile(`(?m)^session_logging = .*\n`)
	vibeLoggingTable = regexp.MustCompile(`(?m)^\[session_logging\][ \t]*\n`)
	vibeSaveLine     = regexp.MustCompile(`(?m)^[ \t]*save_dir[ \t]*=.*\n`)
)

// pinVibeShellTools makes an existing config.toml say managed_shell_tools_enabled = false.
func pinVibeShellTools(home string) error {
	path := filepath.Join(home, "config.toml")
	body, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	const off = "managed_shell_tools_enabled = false\n"
	// only a key ahead of the first table is this setting
	top, tables := string(body), ""
	if at := tomlTable.FindStringIndex(top); at != nil {
		top, tables = top[:at[0]], top[at[0]:]
	}
	if found := vibeShellTools.FindAllString(top, -1); len(found) == 1 && found[0] == off {
		return nil
	}
	return writeFileAtomic(path, []byte(off+vibeShellTools.ReplaceAllString(top, "")+tables), 0o600)
}

// removeInferredVibeAuth removes the sign-in method Vibe recorded in galopin's home by
// inference (auth_mechanism.json with source "inferred": Vibe 3.2.9 writes "api_key" when
// it finds a MISTRAL_API_KEY in the keyring and no account sign-in). `vibe --setup` records
// a later account sign-in in ~/.vibe only, so the guess would hide it for good. A missing,
// unreadable or malformed file, or one with another source, is left alone.
func removeInferredVibeAuth(home string, logf func(string, ...any)) {
	path := filepath.Join(home, "auth_mechanism.json")
	body, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var rec struct {
		Source string `json:"source"`
	}
	if json.Unmarshal(body, &rec) != nil || rec.Source != "inferred" {
		return
	}
	if err := os.Remove(path); err != nil {
		logf("warning: could not remove %s, Vibe may not use a new sign-in: %v", path, err)
	}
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
	var name, prov string
	ctx, in := 0, false // in: inside a [[models]] block
	flush := func() {
		// Only galopin's gateway models: the user's own are not part of the discovery diff.
		if name != "" && ctx > 0 && prov == vibeProviderName {
			out[name] = ctx
		}
		name, prov, ctx = "", "", 0
	}
	for _, line := range strings.Split(string(body), "\n") {
		line = strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(line, "["): // any other table ends a model's own
			flush()
			in = line == "[[models]]"
		case !in:
		case strings.HasPrefix(line, "name = "):
			name, _ = strconv.Unquote(strings.TrimPrefix(line, "name = "))
		case strings.HasPrefix(line, "provider = "):
			prov, _ = strconv.Unquote(strings.TrimPrefix(line, "provider = "))
		case strings.HasPrefix(line, "max_context_length = ") && name != "":
			ctx, _ = strconv.Atoi(strings.TrimPrefix(line, "max_context_length = "))
		}
	}
	flush()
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
	thinking string // the level it starts on, empty for a gateway model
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
		if strings.HasPrefix(line, "[") { // any other table ends a model's own
			flush()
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
		case strings.HasPrefix(line, "thinking = "):
			cur.thinking, _ = strconv.Unquote(strings.TrimPrefix(line, "thinking = "))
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

// vibeModelEffortDefault is the level each of the user's own models starts on. A gateway model
// has none: its default is Vibe's "off", which sends nothing.
func vibeModelEffortDefault(home string) func(modelID string) string {
	return func(modelID string) string {
		entries, _ := vibeConfigEntries(home)
		for _, e := range entries {
			if e.alias == modelID {
				return e.thinking
			}
		}
		return ""
	}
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

// vibeErrorHint turns Vibe's "Missing API key for mistral provider" (JSON-RPC -32000, on
// a turn or a model change to one of Vibe's own Mistral models with no sign-in found), and
// its "Sign in to Mistral to continue." and "Your Mistral sign-in has expired" (3.2.9, whose advice to export a key does not work
// under galopin, which strips it), into what to do about it. Anything else is left as Vibe
// said it.
func vibeErrorHint(message string) string {
	l := strings.ToLower(message)
	missing := strings.Contains(l, "missing") && strings.Contains(l, vibeMistralProvider) &&
		(strings.Contains(l, "api key") || strings.Contains(l, strings.ToLower(vibeMistralKeyVar)))
	expired := strings.Contains(l, "sign in to mistral to continue") || strings.Contains(l, "mistral sign-in") &&
		(strings.Contains(l, "expired") || strings.Contains(l, "cannot be used"))
	if missing || expired {
		return "Vibe has no working Mistral sign-in on this computer: it is missing or has expired. Sign in there with 'galopin launch vibe -- --setup', then restart galopin: Vibe remembers a missing, old or signed-out key until it restarts."
	}
	return ""
}

// vibeEnv is the supervised Vibe's environment: the caller's, with every provider
// credential and VIBE_* setting removed (they override its config file), and its home
// set to galopin's. The loopback proxy is exempt from any HTTP proxy the machine
// configures.
func vibeEnv(home string, base []string) []string { return vibeManifest.environ(home, base) }

// vibeCommand is the argv galopin runs: the pinned, hash-verified copy the install line
// put in galopin's own directory. A vibe-acp from PATH is not used, whatever it is. An
// override is possible only by setting GALOPIN_VIBE_BIN, which `run` logs loudly.
func vibeCommand() ([]string, error) { return vibeManifest.command() }

// vibeOverrideWarning is non-empty when Vibe comes from the override, and says so.
func vibeOverrideWarning() string { return vibeManifest.overrideWarning() }

// vibeInstalledNote says whether Vibe is there.
func vibeInstalledNote() string {
	cmd, err := vibeCommand()
	if err != nil {
		if intelMac() {
			return "warning: " + vibeNoIntelMac
		}
		return "warning: " + err.Error()
	}
	return "Mistral Vibe found at " + cmd[0] + "."
}

// startVibeBackend starts the ACP backend over `vibe-acp` (see startEngineBackend).
func startVibeBackend(ctx context.Context, opts *runOptions, credsPath, stateDir string, pol policy.Policy, protect func(string, string) bool, logf func(string, ...any)) (runningBackend, error) {
	return startEngineBackend(ctx, vibeManifest, nil, credsPath, pol, protect, logf)
}

// vibeModelsDiffFromFile compares a previous model list with the new one.
func vibeModelsDiff(old map[string]int, now []vibeModel) *modelsDiff {
	gm := make([]gooseModel, len(now))
	for i, m := range now {
		gm[i] = gooseModel{ID: m.ID, Context: m.Context}
	}
	return diffModelIDs(old, gm)
}

// vibeModelErrorHint adds, to Mistral's own refusal of a turn on a model of the user's
// account (HTTP 403, which Vibe 3.2.9 words this way), what it most likely means.
func vibeModelErrorHint(home string) func(modelID, message string) string {
	return func(modelID, message string) string {
		if !strings.HasPrefix(message, "The model provider refused this request") {
			return ""
		}
		entries, _ := vibeConfigEntries(home)
		for _, e := range entries {
			if e.alias == modelID && e.provider == vibeMistralProvider {
				return strings.TrimRight(message, ".") + ". Your Mistral account may not include this model: pick another one, or check your plan."
			}
		}
		return ""
	}
}
