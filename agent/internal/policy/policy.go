// Package policy holds the machine's own veto (PROTOCOL.md §4 "C4"): a
// policy.json set once by `enroll` flags, loaded by `run`, and never
// writable over the link. Cerea can ask for what the policy allows; it can
// never change the policy itself.
package policy

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"

	"galopin/internal/decide"
	"galopin/internal/fsutil"
	"galopin/internal/permrules"
)

// Policy is the whole file (PROTOCOL.md §5). Defaults are all the safe
// answer: no workspace outside what's explicitly listed once any root is
// configured, no models beyond the gateway's own.
//
// A policy.json written before the permission selector may still carry
// `autoAccept` or `permission.responders`. Both are ignored on read and gone
// after the first write: the auto-accept responder they gated no longer exists,
// and nothing about a session's blanket (deny, ask or allow) is a machine
// setting. The machine's ceiling, Permission.Max, is what stays.
type Policy struct {
	// Permission is the machine's say over opencode's permission system.
	Permission      Permission `json:"permission"`
	WorkspaceRoots  []string   `json:"workspaceRoots"`
	AllowFreeModels bool       `json:"allowFreeModels"`
	// AllowEngineProviders (`enroll --allow-opencode-provider`) keeps the engine's own
	// built-in providers next to the gateway's: on Vibe its Mistral provider and default
	// models, on opencode every provider (its opencode.json has no enabled_providers).
	// Their models are not gateway models (the deployment neither bills nor tracks them,
	// ADR 0089, 0125, 0158); keeping them is enough to list and accept them. Nil means the
	// file does not say (paired before this was recorded): `run` then reads the choice from
	// opencode.json. Never true for goose.
	AllowEngineProviders *bool `json:"allowEngineProviders,omitempty"`
	// NoVibeSearch (an older pairing, or `policy set --no-vibe-search`) keeps Vibe's web search off although its own
	// providers are kept. It has no effect on anything else.
	NoVibeSearch bool `json:"noVibeSearch,omitempty"`
	// FileDeny is the owner's own list of files to hide (`--file-deny`): hidden
	// everywhere. The built-in secret list (DefaultFileDeny) is not part of it: see
	// ModelFileDeny. A policy.json written before ADR 0180 may carry
	// `noDefaultFileDeny`, which is ignored and dropped at the next write.
	FileDeny []string `json:"fileDeny,omitempty"`
	// PairingRules records which enroll rules this computer was last paired under.
	// Absent (an older pairing) reads 0. From CurrentPairingRules on, a project's own
	// setup loads also beside opencode's own providers (ADR 0180).
	PairingRules int `json:"pairingRules,omitempty"`
	// ProjectConfigOff turns a project's own setup off for this run. Never stored:
	// it is derived (Load, and `run` for what Load cannot know).
	ProjectConfigOff bool `json:"-"`
	// Cerea is Cerea's say over models outside Pystino, shared by every copy of
	// this policy in a run. Nil (enroll, tests) allows what the pairing allows.
	Cerea *OwnModelsGate `json:"-"`
	// UnpinnedProject lets a project's own setup load above a config with no provider
	// allowlist, because the computer keeps opencode's own providers and was paired
	// under the current rules. Never stored; `run` derives it.
	UnpinnedProject bool `json:"-"`
	// Terminal gates every terminal.* op: "allowed" or "denied" (the
	// reading of an absent field; pairing writes allowed). ADR 0090: a terminal
	// is a remote shell with no model and no permission rules in the way. A
	// local `galopin policy set` can only turn it off.
	Terminal string `json:"terminal,omitempty"`
	// MaxTerminals caps concurrently open terminals per machine (default 8).
	// terminal.open beyond it answers invalid.
	MaxTerminals int `json:"maxTerminals,omitempty"`
	// CommandShell gates the shell expansion a slash command's template can
	// do (PROTOCOL.md §6 session.command): "allowed" or "denied" (the
	// reading of an absent field; pairing writes allowed). While denied,
	// session.command refuses a command whose template expands shell AND
	// every command whose shell is unknown (an MCP prompt, an ACP command)
	// — the expansion runs outside every permission rule. A local
	// `galopin policy set` can only turn it off.
	CommandShell string `json:"commandShell,omitempty"`
	// AgentTools gates galopin's own agent-coordination tools
	// (session_list/session_spawn/session_send, PROTOCOL.md §6 "Agent
	// tools"): "allowed" (the default, written at pairing) or "denied"
	// (`galopin policy set --no-agent-tools`). Allowed adds nothing without a
	// per-call approval that auto-accept cannot reach, so it is on by
	// default; denied installs no tool at all. A local `galopin policy set`
	// can only turn it off.
	AgentTools string `json:"agentTools,omitempty"`
	// RelayedCoordination is this machine's veto over relayed coordination
	// (ADR 0121): other computers of the same owner reading, messaging and
	// starting sessions here through Cerea. "allowed" or "denied"; absent reads
	// ALLOWED (the owner's choice: on by default; the caller's card and this
	// machine's own permission words bound what a request can do). "denied"
	// refuses every inbound coord.* request, `coord.list` included.
	// `agentTools: denied` implies denied. `policy set --no-relayed-coordination`
	// can only turn it off.
	RelayedCoordination string `json:"relayedCoordination,omitempty"`
	// BackgroundSubagents gates opencode's subagent tool: "allowed" or "denied". A
	// policy.json without the field reads denied (pairing writes allowed). opencode 2 runs every subagent in the background and has
	// no switch for it, so while denied the floor denies the tool outright. A local
	// `galopin policy set` can only turn it off.
	BackgroundSubagents string `json:"backgroundSubagents,omitempty"`
	// RemoteUpgrade is the owner's veto over upgrading this galopin from Cerea's Upgrade
	// button (the `machine.upgrade` op): "allowed" or "denied"; absent reads allowed.
	// `enroll --no-remote-upgrade` and `galopin policy set --no-remote-upgrade` turn it
	// off; `enroll --allow-remote-upgrade` turns it back on. Absent reads allowed unless both the
	// terminal and the command shell are denied (RemoteUpgradeAllowed). Never settable over the link.
	RemoteUpgrade string `json:"remoteUpgrade,omitempty"`
}

// Permission is what the machine decides about opencode's permissions
// (PROTOCOL.md §6 "Permissions"). Nothing in it is writable over the link.
type Permission struct {
	// Deny is the owner's local deny (ADR 0109): classes (edit, command, web,
	// outside, secrets, agents, tools) galopin refuses on this machine whatever
	// the session's word. Refuse-only; `enroll --deny` and `policy set --deny`
	// add, `policy set --no-deny` removes; never writable over the link.
	Deny []string `json:"deny,omitempty"`
	// Rules, Limits and Max are retired (ADR 0109): read from an older
	// policy.json, reported and ignored for one release, dropped at the next
	// write.
	Rules  map[string]string `json:"rules,omitempty"`
	Limits map[string]string `json:"limits,omitempty"`
	Max    map[string]string `json:"max,omitempty"`
	// Notices are what loading a retired field owes the owner; `policy show`
	// and `run` print them. Not persisted.
	Notices []string `json:"-"`
	// SafeDirs are the machine's safe external directories (PROTOCOL.md §6
	// "Permissions"): absolute paths whose contents never ask, under every
	// selector word. The pointer carries the three states the file can hold:
	// nil (the field absent) is the default list — expanded for this
	// machine's user and filtered to the directories that exist, see
	// DefaultSafeDirs — an empty list is none, and a list is exactly those
	// entries. A safe directory is one the agent may WRITE into
	// (external_directory does not separate read from write), so the list
	// stays short. `enroll --safe-dir` gives one (replacing the default);
	// a local `galopin policy set --no-safe-dir` may only remove entries.
	SafeDirs *[]string `json:"safeDirs,omitempty"`
}

// defaultSafeDirs is DefaultSafeDirs with the home directory given, so a
// test can pin it.
func defaultSafeDirs(home string) []string {
	dirs := []string{"/tmp"}
	if tmp := os.TempDir(); tmp != "" {
		dirs = append(dirs, tmp)
	}
	if home != "" {
		// Named build caches only, never the cache root: ~/.cache also holds
		// programs other tools run (opencode's own bin/, Playwright's
		// browsers) and other tools' state, and a write there would run code
		// past the bash ceiling.
		for _, base := range cacheBases(home) {
			for _, name := range safeCacheNames {
				dirs = append(dirs, filepath.Join(base, name))
			}
		}
		dirs = append(dirs,
			filepath.Join(home, "go", "pkg", "mod"),
			filepath.Join(home, ".npm"),
			filepath.Join(home, ".local", "share", "pnpm"),
		)
	}
	// Keep the first of any duplicate, and only the entries that exist: the
	// list is a guess about this machine, and a directory that is not there
	// allows nothing. Entries the environment can only have named by
	// accident (a TMPDIR inside the config directory, say) are dropped: see
	// defaultSafeDirForbidden.
	seen := map[string]bool{}
	var out []string
	for _, d := range dirs {
		d = filepath.Clean(d)
		if d == "" || !filepath.IsAbs(d) || seen[d] || defaultSafeDirForbidden(home, d) {
			continue
		}
		if info, err := os.Stat(d); err != nil || !info.IsDir() {
			continue
		}
		seen[d] = true
		out = append(out, d)
	}
	return out
}

// safeCacheNames are the build caches under the user's cache directory the
// default list allows: compilers' and package managers' own stores.
var safeCacheNames = []string{"go-build", "pip", "uv", "pnpm", "node-gyp"}

// cacheBases is the user's cache directory: $XDG_CACHE_HOME when set, and
// ~/.cache either way (tools differ on which one they honour).
func cacheBases(home string) []string {
	bases := []string{filepath.Join(home, ".cache")}
	if xdg := os.Getenv("XDG_CACHE_HOME"); xdg != "" && filepath.Clean(xdg) != bases[0] {
		bases = append(bases, filepath.Clean(xdg))
	}
	return bases
}

// defaultSafeDirForbidden reports whether dir is somewhere a safe directory
// must never name, whatever the environment says: the home directory itself,
// its config, its ssh directory, its personal bin, the cache root, or
// opencode's own cache (which holds programs opencode runs). A safe directory is one
// the agent may write into, and none of these is ever that — galopin's own
// state (policy.json, the opencode config it owns) lives under the config
// directory. Only the default expansion is filtered this way; an entry the
// owner named in policy.json is the owner's word.
func defaultSafeDirForbidden(home, dir string) bool {
	if home == "" {
		return false
	}
	if dir == home {
		return true
	}
	for _, base := range cacheBases(home) {
		if dir == base {
			return true
		}
		if op := filepath.Join(base, "opencode"); dir == op || strings.HasPrefix(dir, op+string(filepath.Separator)) {
			return true
		}
	}
	for _, bad := range []string{
		filepath.Join(home, ".config"), filepath.Join(home, ".ssh"),
		filepath.Join(home, ".local", "bin"),
	} {
		if dir == bad || strings.HasPrefix(dir, bad+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

// DefaultSafeDirs is the safe-directory list a policy.json without
// permission.safeDirs gets: the temp and toolchain caches a build or test
// run needs (/tmp and the temp dir, the named build caches under the user's
// cache directory — go-build, pip, uv, pnpm, node-gyp — ~/go/pkg/mod, ~/.npm,
// ~/.local/share/pnpm), expanded for this machine's user, only the entries
// that exist. Conservative on purpose — a safe directory is one the agent
// may write into — so it never names the home directory itself, a config
// directory or a credential store.
func DefaultSafeDirs() []string {
	home, _ := os.UserHomeDir()
	return defaultSafeDirs(home)
}

// EffectiveSafeDirs is the safe-directory list in force: the entries the
// policy names, or the default list when it names none (the field absent).
func (p Permission) EffectiveSafeDirs() []string {
	if p.SafeDirs == nil {
		return DefaultSafeDirs()
	}
	return *p.SafeDirs
}

// DisplaySafeDirs is a safe-directory list as a person reads it: an entry
// under the machine user's home directory with the home prefix replaced by
// "~". Entries outside it pass through unchanged; a list is never empty
// just because the home directory could not be read.
func DisplaySafeDirs(dirs []string) []string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return dirs
	}
	out := make([]string, 0, len(dirs))
	for _, d := range dirs {
		if rest, ok := strings.CutPrefix(d, home); ok && (rest == "" || strings.HasPrefix(rest, string(filepath.Separator))) {
			d = "~" + rest
		}
		out = append(out, d)
	}
	return out
}

// Validate refuses a value that would silently mean something else: an action
// word that is not one of the three (a typo in a ceiling must not uncap), a
// pattern where a key is expected, or a safe directory that is not an
// absolute, clean path (a relative one would allow whatever the working
// directory happens to be).
func (p Permission) Validate() error {
	// The retired fields (rules, limits, max) are not validated: they are
	// ignored, and a typo in one must not stop galopin from starting.
	for i, d := range p.Deny {
		if _, err := decide.ParseDeny(d); err != nil {
			return fmt.Errorf("permission.deny[%d]: %w", i, err)
		}
	}
	if p.SafeDirs != nil {
		for i, d := range *p.SafeDirs {
			if d == "" || !filepath.IsAbs(d) || filepath.Clean(d) != d {
				return fmt.Errorf("permission.safeDirs[%d]: %q is not an absolute directory path", i, d)
			}
		}
	}
	return nil
}

// Older versions had two settings, "files" ("read"/"off") and "fileWrite"
// ("allowed"/"denied"). The computer's user can now always browse and edit its
// workspaces from Cerea: Load ignores them and the next write drops them.
var retiredKeys = []string{"files", "fileWrite", "noDefaultFileDeny", "projectConfig"}

// FileSwitchesIgnoredNotice is what loading a policy.json that still turns the
// file browser or saving off owes the owner.
const FileSwitchesIgnoredNotice = "policy.json turns file browsing or saving off: that is ignored now, and you can always browse and edit this computer's workspaces from Cerea."

// TerminalAllowed and TerminalDenied are Policy.Terminal's two values.
const (
	TerminalAllowed = "allowed"
	TerminalDenied  = "denied"
)

// CurrentPairingRules is what enroll records in Policy.PairingRules.
const CurrentPairingRules = 2

// DefaultMaxTerminals is Policy.MaxTerminals's value when unset (PROTOCOL.md §4/§9.3).
const DefaultMaxTerminals = 8

// DefaultFileDeny is the secret deny list (PROTOCOL.md §9.4). A "!" entry
// exempts what the entries before it matched. It is not a boundary against
// the agent or a terminal; it keeps secrets off screens and out of logs.
//
// `.env` files are not on it (owner's decision, 2026-11-03): reading and fixing
// a project's settings is a normal thing to do from the explorer, and the owner
// is the only one looking. `--file-deny '.env' --file-deny '.env.*'` puts them
// back on a machine. The agent still asks before reading one (internal/decide).
var DefaultFileDeny = []string{
	"*.pem", "*.key", "*.p12", "*.pfx", "*.kdbx",
	"id_rsa*", "id_ecdsa*", "id_ed25519*",
	".netrc", ".npmrc", ".pypirc", ".git-credentials",
	".aws/credentials", ".docker/config.json", "*.tfstate", "secrets.y*ml",
	// The Mistral sign-in Vibe keeps in files where there is no system keyring.
	".vibe/oidc_tokens.json", ".vibe/.env",
}

// TerminalAllowed reports whether this machine permits terminal.* ops at
// all. Absent reads denied; `enroll` allows it, `policy set --no-terminal` denies it.
func (p Policy) TerminalAllowed() bool { return p.Terminal == TerminalAllowed }

// CommandShellAllowed reports whether this machine permits a command's
// template to expand shell. Absent reads denied; `enroll` allows it.
func (p Policy) CommandShellAllowed() bool { return p.CommandShell == TerminalAllowed }

// AgentToolsAllowed reports whether galopin installs its agent-coordination
// tools. Default allowed: an owner opts out with `policy set --no-agent-tools`.
func (p Policy) AgentToolsAllowed() bool { return p.AgentTools != TerminalDenied }

// RelayedCoordinationAllowed reports whether this machine answers relayed
// coordination requests (ADR 0121). Absent reads allowed; denied agent tools
// imply denied.
func (p Policy) RelayedCoordinationAllowed() bool {
	return p.AgentToolsAllowed() && p.RelayedCoordination != TerminalDenied
}

// ProjectConfigAllowed reports whether opencode loads a workspace's own config. It
// always does (ADR 0180), except where ProjectConfigOff was set for this run.
func (p Policy) ProjectConfigAllowed() bool { return !p.ProjectConfigOff }

// BackgroundSubagentsAllowed reports whether opencode may run background
// subagents (task background:true). Absent reads denied; `enroll` allows it.
func (p Policy) BackgroundSubagentsAllowed() bool {
	return p.BackgroundSubagents == TerminalAllowed
}

// RemoteUpgradeAllowed reports whether Cerea may start an upgrade of this galopin. An explicit
// word wins. Absent reads allowed (the installer it runs is the one the owner would paste by
// hand), except on a machine that denies both the terminal and the command shell: that owner
// expects Cerea cannot run code here, and an upgrade is a remote code path, so it reads denied
// until `enroll --allow-remote-upgrade` says otherwise.
func (p Policy) RemoteUpgradeAllowed() bool {
	switch p.RemoteUpgrade {
	case TerminalDenied:
		return false
	case TerminalAllowed:
		return true
	}
	return p.TerminalAllowed() || p.CommandShellAllowed()
}

// EffectiveMaxTerminals is p.MaxTerminals, or DefaultMaxTerminals when unset.
func (p Policy) EffectiveMaxTerminals() int {
	if p.MaxTerminals <= 0 {
		return DefaultMaxTerminals
	}
	return p.MaxTerminals
}

// PromptSecretDeny is what a command's @file reference may never pull into a
// prompt, on top of ModelFileDeny: the .env files the explorer shows. A
// reference lands in the transcript and the gateway's logs with no ask, the
// exact path the agent's own ask before reading a *.env file guards.
var PromptSecretDeny = []string{
	".env", ".env.*", "!.env.example", "!.env.sample", "!.env.template", ".envrc",
}

// EffectiveFileDeny is what is hidden where the user looks (file browser, search,
// git, downloads, change review, shown files): the owner's own list only.
func (p Policy) EffectiveFileDeny() []string {
	return append([]string(nil), p.FileDeny...)
}

// ModelFileDeny is what never goes to a model without the user choosing the file
// (shared folders, @file in a slash command, files sent to be read or
// transcribed): the owner's list and the built-in secret list, with no switch.
// The built-in list comes last, so a "!" entry of the owner's cannot lift it.
func (p Policy) ModelFileDeny() []string {
	return append(p.EffectiveFileDeny(), DefaultFileDeny...)
}

// GatewayProviderID is the provider id `enroll` writes into opencode.json
// (store.go's buildOpencodeConfig). Unless OutsideModelsAllowed, this is
// the only provider whose models are ever listed or accepted — see
// FilterModelIDs.
const GatewayProviderID = "pystino"

// IsGatewayModel reports whether a model is a gateway model: its provider is
// the gateway, or its id carries the gateway's "<provider>/" prefix. providerID
// may be empty when the caller only has an id. A bare alias is a gateway model
// only when the machine's offer stamps the gateway provider on it.
func IsGatewayModel(id, providerID string) bool {
	return providerID == GatewayProviderID || strings.HasPrefix(id, GatewayProviderID+"/")
}

// Default is what a machine with no policy.json at all gets: everything
// closed. `enroll`'s flags are what opens any of it.
func Default() Policy {
	return Policy{
		Permission:          Permission{},
		AllowFreeModels:     false,
		Terminal:            TerminalDenied,
		CommandShell:        TerminalDenied,
		AgentTools:          TerminalAllowed,
		BackgroundSubagents: TerminalDenied,
	}
}

// Load reads policy.json, or returns Default() when the file does not
// exist — a machine that has never run `enroll` with any policy flag has
// the safe defaults, not a missing-file error.
func Load(path string) (Policy, error) {
	body, err := fsutil.ReadFileOrEmpty(path)
	if err != nil {
		return Policy{}, err
	}
	if body == nil {
		return Default(), nil
	}
	var p Policy
	if err := json.Unmarshal(body, &p); err != nil {
		return Policy{}, fmt.Errorf("parsing %s: %w", path, err)
	}
	if err := p.Permission.Validate(); err != nil {
		return Policy{}, fmt.Errorf("%s: %w", path, err)
	}
	// Retired limits, ceilings and rules are dropped and reported (ADR 0109).
	p.Permission.Normalize()
	var retired struct {
		Files     any `json:"files"`
		FileWrite any `json:"fileWrite"`
	}
	if json.Unmarshal(body, &retired) == nil && (retired.Files == "off" || retired.FileWrite == "denied") {
		p.Permission.Notices = append(p.Permission.Notices, FileSwitchesIgnoredNotice)
	}
	if p.Terminal == "" {
		p.Terminal = TerminalDenied
	}
	if p.CommandShell == "" {
		p.CommandShell = TerminalDenied
	}
	if p.AgentTools == "" {
		p.AgentTools = TerminalAllowed
	}
	// An older pairing that keeps the engine's own providers: nothing limits which
	// server a project's setup names, so it stays ignored until paired again.
	p.ProjectConfigOff = p.OwnPaired() && p.PairingRules < CurrentPairingRules
	if p.BackgroundSubagents == "" {
		p.BackgroundSubagents = TerminalDenied
	}
	return p, nil
}

// Save persists policy.json atomically at 0600 (R8, via fsutil).
func Save(path string, p Policy) error {
	p.Permission.Normalize()
	body, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	return fsutil.WriteFileAtomic(path, append(body, '\n'), 0o600)
}

// SaveKeepingUnknown is Save, keeping the top-level settings already in the
// file that this version does not know: another program's newer galopin may use
// the same file.
func SaveKeepingUnknown(path string, p Policy) error {
	existing, err := fsutil.ReadFileOrEmpty(path)
	if err != nil {
		return err
	}
	var old, next map[string]json.RawMessage
	if existing != nil {
		if err := json.Unmarshal(existing, &old); err != nil {
			return fmt.Errorf("parsing %s: %w", path, err)
		}
	}
	p.Permission.Normalize()
	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(body, &next); err != nil {
		return err
	}
	for _, f := range reflect.VisibleFields(reflect.TypeOf(p)) {
		name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
		delete(old, name)
	}
	for _, name := range retiredKeys {
		delete(old, name)
	}
	for name, value := range old {
		next[name] = value
	}
	body, err = json.MarshalIndent(next, "", "  ")
	if err != nil {
		return err
	}
	return fsutil.WriteFileAtomic(path, append(body, '\n'), 0o600)
}

// AllowsWorkspace reports whether path is permitted by p.WorkspaceRoots. No
// roots configured means unrestricted (the enroll-time default: an operator
// who never passed --workspace-root hasn't opted into confinement).
func (p Policy) AllowsWorkspace(path string) (bool, error) {
	return Allowed(p.WorkspaceRoots, path)
}

// Allowed is the pure, testable check behind AllowsWorkspace: path is
// permitted when roots is empty, or when path resolves (Clean +
// EvalSymlinks) to one of roots or a descendant of one. Resolving both
// sides defeats a workspace path that is a symlink pointing outside every
// configured root — a bare prefix check on the unresolved strings would
// miss that.
func Allowed(roots []string, path string) (bool, error) {
	if len(roots) == 0 {
		return true, nil
	}
	resolved, err := ResolvePath(path)
	if err != nil {
		return false, err
	}
	for _, root := range roots {
		resolvedRoot, err := ResolvePath(root)
		if err != nil {
			// An unreadable or since-deleted root can't match anything; it
			// simply contributes no permission, rather than failing every
			// check that happens to run after it.
			continue
		}
		// The root "/" already ends in the separator.
		below := strings.TrimSuffix(resolvedRoot, string(filepath.Separator)) + string(filepath.Separator)
		if resolved == resolvedRoot || strings.HasPrefix(resolved, below) {
			return true, nil
		}
	}
	return false, nil
}

// ResolvePath makes path absolute, cleans it, and resolves symlinks — the
// canonical form every workspace-root comparison in this package is done
// against.
func ResolvePath(path string) (string, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", fmt.Errorf("resolving %s: %w", path, err)
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", fmt.Errorf("resolving %s: %w", path, err)
	}
	return filepath.Clean(resolved), nil
}

// OwnPaired reports whether the pairing kept the engine's own providers,
// whatever Cerea allows now.
func (p Policy) OwnPaired() bool {
	return p.AllowEngineProviders != nil && *p.AllowEngineProviders
}

// OwnProviders reports whether the engine's own providers are in force: the
// pairing kept them and Cerea allows models outside Pystino.
func (p Policy) OwnProviders() bool { return p.OwnPaired() && !p.Cerea.Off() }

// OutsideModelsAllowed reports whether models that do not go through the gateway are
// listed and accepted: free models were allowed, or the engine's own providers kept,
// and Cerea allows them.
func (p Policy) OutsideModelsAllowed() bool {
	return (p.AllowFreeModels || p.OwnPaired()) && !p.Cerea.Off()
}

// VibeSearchAllowed reports whether Vibe's own web search tool is on: it needs the
// user's Mistral account, so only with Vibe's own providers kept.
func (p Policy) VibeSearchAllowed() bool {
	return p.OwnProviders() && !p.NoVibeSearch
}

// FilterModelIDs applies OutsideModelsAllowed to a list of "<providerId>/<model>"
// ids: unrestricted when true, else only ids under GatewayProviderID.
// Kept provider-agnostic (ids, not backend.Model) so this package never
// needs to import internal/backend. This is a whitelist over ids alone and
// deliberately does not call IsGatewayModel: it has no provider to read, and a
// bare alias must stay out until the machine's offer stamps it.
func (p Policy) FilterModelIDs(ids []string) []string {
	if p.OutsideModelsAllowed() {
		return ids
	}
	prefix := GatewayProviderID + "/"
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if strings.HasPrefix(id, prefix) {
			out = append(out, id)
		}
	}
	return out
}

// Live is the permission part of the policy as a running agent holds it. The
// rest of policy.json is read once at start; the permission part is the one
// piece that may change under a running process, and only downward: a ceiling
// or a rule tightened with `galopin policy set`, takes effect without a restart of galopin. A looser file is not picked up
// until the next `run` (loosening needs `enroll`, as everywhere else).
type Live struct {
	mu sync.RWMutex
	p  Permission
	// safeDirs is the effective list in force: the file's entries, or the
	// default expanded for this machine when the file says nothing. Tighten
	// may only shrink it.
	safeDirs []string
}

// NewLive starts from the permission policy `run` loaded.
func NewLive(p Permission) *Live {
	p = clonePermission(p)
	p.Normalize()
	return &Live{p: clonePermission(p), safeDirs: p.EffectiveSafeDirs()}
}

// Permission is a copy of the current permission policy.
func (l *Live) Permission() Permission {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return clonePermission(l.p)
}

// Layers is the machine's permission inputs for composing a session's rules.
func (l *Live) Layers() permrules.Layers {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return permrules.Layers{
		Ceiling:  l.p.Ceiling(),
		SafeDirs: append([]string(nil), l.safeDirs...),
		Deny:     append([]string(nil), l.p.Deny...),
	}
}

// Change says what a Tighten took in.
type Change struct {
	// Tightened: a ceiling key or a rule of the machine's own now permits less
	// than it did, or a safe directory was removed from the list. This is what
	// makes a restart of opencode necessary, because an "always" it holds
	// outranks every rule.
	Tightened bool
}

// Any reports whether anything changed.
func (c Change) Any() bool { return c.Tightened }

// Tighten takes in a newly read permission policy, keeping the stricter of each
// key and never raising anything: a ceiling the file now loosens stays as it
// was, a rule it raises stays lowered. The safe directories shrink the same
// way, and only when the file names the list at all: an entry it adds where
// there was none is ignored (a local set may only remove), and a file that
// does not speak of safe directories leaves them as they are.
func (l *Live) Tighten(next Permission) Change {
	l.mu.Lock()
	defer l.mu.Unlock()
	var ch Change
	next = clonePermission(next)
	next.Normalize()
	have := l.p.DenySet()
	for c := range next.DenySet() {
		if !have[c] {
			l.p.Deny = append(l.p.Deny, string(c))
			have[c] = true
			ch.Tightened = true
		}
	}
	l.p.Normalize2()
	if next.SafeDirs != nil {
		drop := map[string]bool{}
		for _, d := range *next.SafeDirs {
			drop[d] = true
		}
		kept := make([]string, 0, len(l.safeDirs))
		removed := false
		for _, d := range l.safeDirs {
			if drop[d] {
				kept = append(kept, d)
			} else {
				removed = true
			}
		}
		if removed {
			l.safeDirs = kept
			ch.Tightened = true
		}
	}
	return ch
}

func clonePermission(p Permission) Permission {
	var out Permission
	out.Deny = append([]string(nil), p.Deny...)
	out.Notices = append([]string(nil), p.Notices...)
	if p.SafeDirs != nil {
		s := append([]string(nil), *p.SafeDirs...)
		out.SafeDirs = &s
	}
	return out
}
