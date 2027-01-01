package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// credentials is everything serve needs to keep the proxy authenticated,
// and nothing opencode itself needs. The access token is cached here so the
// first proxied request does not pay for a refresh; the refresh token is the
// durable secret. Both live at 0600 and are never logged.
type credentials struct {
	Issuer        string `json:"issuer"`
	TokenEndpoint string `json:"token_endpoint"`
	// RevocationEndpoint is recorded at enroll so a revoked machine can
	// revoke its refresh token without rediscovering the IdP; empty on a
	// file written before this field, which falls back to discovery.
	RevocationEndpoint string `json:"revocation_endpoint,omitempty"`
	ClientID           string `json:"client_id"`
	Gateway            string `json:"gateway"`
	Group              string `json:"group"`
	// BillToDefault drops the pin: the shim sends no x-bill-to and the
	// gateway bills each request to the user's default billing group — the
	// one the Pystino console's group picker sets (PUT
	// /api/me/default-billing-group). Absent on older files, which means
	// false: an older file's empty group must not silently start following.
	BillToDefault bool   `json:"bill_to_default,omitempty"`
	RefreshToken  string `json:"refresh_token"`
	AccessToken   string `json:"access_token"`
	ExpiresIn     int    `json:"expires_in"`
	ObtainedAt    int64  `json:"obtained_at_unix"`
	// ShimPort is the loopback port enroll chose and wrote into
	// opencode.json's baseURL; serve honours it so the two ends agree without
	// the human passing --port. Omitted (0) falls back to defaultShimPort.
	ShimPort int `json:"shim_port,omitempty"`
	// ShimSecret is the per-install bearer the shim requires of its caller
	// (C3): enroll mints it once and writes it into opencode's provider
	// apiKey, so opencode sends it as `Authorization: Bearer <secret>`
	// instead of the real gateway bearer, which never reaches opencode's
	// config or the loopback socket. Empty on a credential file written by
	// an enroll that predates this field; the shim then refuses every
	// request rather than silently running unauthenticated.
	ShimSecret string `json:"shim_secret,omitempty"`
	// CereaOrigin is the Cerea origin `run` dials by default (PROTOCOL.md
	// §3): recorded at enroll time so a plain `galopin run` (no
	// --cerea) works the same way `galopin serve` already needs no
	// flags beyond what enroll wrote.
	CereaOrigin string `json:"cerea_origin,omitempty"`
	// OpencodeConfig is the ABSOLUTE path of the opencode.json enroll wrote,
	// so a plain `galopin run` finds it wherever enroll was run from (it
	// exports it as OPENCODE_CONFIG; the supervised opencode ignores project
	// config, so it has no other way to learn the pystino provider). Empty on
	// a file written before this field: run then warns (resolveOpencodeConfig).
	OpencodeConfig string `json:"opencode_config,omitempty"`
	// Mode is "connectors" for a machine enrolled with --connectors-only
	// (PROTOCOL.md §10.2): `run` then starts no backend. Empty is an agent
	// machine.
	Mode string `json:"mode,omitempty"`
	// Engine is the coding engine `enroll --engine` chose (ADR 0110): "goose"
	// makes a plain `run` supervise `goose acp` with galopin's own goose
	// config. Empty means opencode, the default, and is what older files hold.
	Engine string `json:"engine,omitempty"`
}

// refreshSkew makes serve refresh a little before expiry, so no proxied
// request rides a token that dies mid-flight.
const refreshSkew = 60 * time.Second

// needsRefresh reports whether the cached access token is within the skew of
// expiry (or already past it) — the one decision serve makes before reusing
// it. Split out so it is unit-testable without a clock or an HTTP round trip.
func (c *credentials) needsRefresh(now time.Time) bool {
	return !c.accessExpiry().After(now.Add(refreshSkew))
}

// accessExpiry converts the token response's relative lifetime into the
// absolute instant serve compares against. A missing lifetime defaults
// conservative (see tokenSet), so this only guards against a zero value.
func (c *credentials) accessExpiry() time.Time {
	lifetime := c.ExpiresIn
	if lifetime <= 0 {
		lifetime = defaultExpiresIn
	}
	return time.Unix(c.ObtainedAt, 0).Add(time.Duration(lifetime) * time.Second)
}

// credentialsFileName is credentials.json's name inside defaultStateDir —
// no "pystino-" prefix needed now that it lives in its own directory rather
// than beside opencode's own files.
const credentialsFileName = "credentials.json"

// defaultStateDir is where galopin keeps everything it writes on its own
// behalf: credentials.json, machine-id, policy.json, revoked,
// opencode-overlay.json, workspaces.json and the status file. One directory
// per machine, no longer shared with opencode's own config (see migrate.go
// for what moves a pre-galopin install's files here).
func defaultStateDir() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("locating config dir: %w", err)
	}
	return filepath.Join(dir, "galopin"), nil
}

// legacyStateDir is where enroll/run/serve kept every one of those same
// files before the move into defaultStateDir: beside opencode's own
// config, each name prefixed pystino- to avoid colliding with opencode's
// own files in that shared directory (see migrate.go).
func legacyStateDir() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("locating config dir: %w", err)
	}
	return filepath.Join(dir, "opencode"), nil
}

// defaultCredsPath is credentials.json in defaultStateDir — one directory,
// one enrollment per machine.
func defaultCredsPath() (string, error) {
	dir, err := defaultStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, credentialsFileName), nil
}

// opencodeConfigFileName is the opencode.json enroll writes by default, next
// to credentials.json.
const opencodeConfigFileName = "opencode.json"

// defaultOpencodeConfigPath is where enroll writes opencode.json when no
// --output is given: in the same directory as the credential file it is
// writing (the galopin state dir by default), never the caller's cwd and never
// opencode's own global config, which is the person's.
func defaultOpencodeConfigPath(credsPath string) string {
	return filepath.Join(filepath.Dir(credsPath), opencodeConfigFileName)
}

// resolveOpencodeConfig decides the OPENCODE_CONFIG `run` hands opencode:
// an explicit --opencode-config always wins; else the path enroll recorded,
// when that file still exists; else "" (opencode's own discovery, the
// behaviour before enroll recorded anything). A warning is returned for the
// cases that leave the supervised opencode without the pystino provider, for
// the caller to print once.
func resolveOpencodeConfig(flagValue string, creds *credentials) (path, warning string) {
	if flagValue != "" {
		return flagValue, ""
	}
	if creds.OpencodeConfig == "" {
		if e := creds.Engine; e == engineGoose || e == engineVibe {
			return "", fmt.Sprintf("this machine's engine is %s, which has no opencode.json (enroll writes one only for --engine opencode), so an opencode started here has no pystino provider. Pass --opencode-config <path to an opencode.json>, or use 'galopin launch opencode', which builds its own for the launch.", e)
		}
		return "", "this machine was enrolled before enroll recorded where it wrote opencode.json, so the supervised opencode may have no pystino provider (the panel then lists no models). Re-run 'galopin enroll', or pass --opencode-config <path to the opencode.json enroll wrote>."
	}
	if _, err := os.Stat(creds.OpencodeConfig); err != nil {
		return "", fmt.Sprintf("the opencode.json enroll wrote (%s) is not readable (%v), so the supervised opencode may have no pystino provider. Re-run 'galopin enroll', or pass --opencode-config <path>.", creds.OpencodeConfig, err)
	}
	return creds.OpencodeConfig, ""
}

// resolveDefaultCredsPath is the credential path enroll writes and run
// reads when no --creds is given: always the galopin state dir, after moving
// a pre-galopin install's files there, so the new file never lands beside a
// stale legacy one and every later reader finds it in one place.
func resolveDefaultCredsPath() (string, error) {
	if err := migrateLegacyState(); err != nil {
		return "", err
	}
	return defaultCredsPath()
}

// saveCredentials writes the file at 0600, atomically (R8): a crash, a full
// disk or a concurrent writer mid-write must never leave a truncated file
// behind, since it holds the only copy of the refresh token.
func saveCredentials(path string, creds *credentials) error {
	body, err := json.MarshalIndent(creds, "", "  ")
	if err != nil {
		return err
	}
	if err := writeFileAtomic(path, append(body, '\n'), 0o600); err != nil {
		return fmt.Errorf("writing creds: %w", err)
	}
	return nil
}

// loadCredentials reads the file serve runs from. A corrupt file is a hard
// stop: half a credential would only fail later inside a proxied request.
func loadCredentials(path string) (*credentials, error) {
	body, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("reading creds (run 'galopin enroll' first): %w", err)
	}
	var creds credentials
	if err := json.Unmarshal(body, &creds); err != nil {
		return nil, fmt.Errorf("parsing creds: %w", err)
	}
	// Gateway is deliberately not required here: it only matters to the
	// shim's forwarding (checked separately, in runServe and run's shim
	// startup), not to refreshing the token itself — `run --no-shim` has no
	// gateway to forward to at all (its opencode points straight at a
	// caller-provided config, e.g. a mock LLM in tests).
	if creds.RefreshToken == "" || creds.TokenEndpoint == "" {
		return nil, fmt.Errorf("creds file is incomplete: re-run 'galopin enroll'")
	}
	return &creds, nil
}

// opencodeLimit carries the gateway's context/output hints into the shape
// opencode understands, mirroring deploy/opencode/opencode.json.template.
// Both keys are REQUIRED by opencode's config schema for custom-provider
// models — omit either and opencode refuses the whole file ("Missing key
// provider.pystino.models.<id>.limit.output"), which is why the zero
// values below are never emitted (omitempty would lie about that).
type opencodeLimit struct {
	Context int `json:"context"`
	// Input is the gateway's own prompt cap, when it is below the window: opencode
	// then summarises in time without taking the reply's room off the cap.
	Input  int `json:"input,omitempty"`
	Output int `json:"output"`
}

// opencodeModel is one entry of the provider models map: the id is the
// gateway's model name.
type opencodeModel struct {
	Name  string         `json:"name"`
	Limit *opencodeLimit `json:"limit,omitempty"`
	// Variants are opencode's per-model option sets a prompt can pick by id
	// (its "variant"): here the thinking-effort levels of a reasoning model,
	// each one reasoningEffort, which @ai-sdk/openai-compatible sends as the
	// request's reasoning_effort.
	Variants map[string]map[string]string `json:"variants,omitempty"`
	// Attachment mirrors opencode's per-model `attachment` flag: true means
	// the Read tool renders image files into the prompt instead of
	// answering "this model does not support image input". Set from the
	// gateway's input_modalities, so the catalogue — not galopin — decides.
	Attachment *bool `json:"attachment,omitempty"`
	// Modalities carries the gateway's input list through to opencode's
	// per-model `modalities.input` (its schema: text, audio, image, video,
	// pdf), so UI affordances follow the same claim. Omitted when the
	// gateway says nothing (a pre-modality catalogue): opencode's own
	// defaults then apply.
	Modalities *opencodeModalities `json:"modalities,omitempty"`
}

// opencodeModalities is opencode's per-model modality claim
// (config.json's $defs/ModalitiesConfig).
type opencodeModalities struct {
	Input []string `json:"input,omitempty"`
}

// opencodeInputModalities keeps the gateway's input modalities that opencode's
// config schema accepts (text, audio, image, video, pdf) and drops the rest. The
// schema is an enum and rejects the whole file on an unknown value, so opencode
// does not start at all: Pystino's Anthropic discovery lists "file" (documents),
// which made a machine whose gateway offered an Anthropic model read as online
// with every workspace request failing. "file" is what opencode calls "pdf".
func opencodeInputModalities(in []string) []string {
	allowed := map[string]bool{"text": true, "audio": true, "image": true, "video": true, "pdf": true}
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, m := range in {
		if m == "file" {
			m = "pdf"
		}
		if allowed[m] && !seen[m] {
			seen[m] = true
			out = append(out, m)
		}
	}
	return out
}

// effortVariants are a model's thinking levels as opencode variants, nil when
// it offers none (the entry then has no variants key).
func effortVariants(m gatewayModel) map[string]map[string]string {
	levels := effortLevels(m)
	if len(levels) == 0 {
		return nil
	}
	out := map[string]map[string]string{}
	for _, level := range levels {
		out[level] = map[string]string{"reasoningEffort": level}
	}
	return out
}

func hasFeature(features []string, want string) bool {
	for _, f := range features {
		if strings.EqualFold(f, want) {
			return true
		}
	}
	return false
}

// opencodeProvider is the pystino entry under "provider". options.apiKey is
// where opencode's @ai-sdk/openai-compatible provider reads the bearer it
// sends as Authorization — here that's the per-install shim secret (C3),
// never the gateway's own bearer, which opencode never sees.
type opencodeProvider struct {
	NPM     string                   `json:"npm"`
	Name    string                   `json:"name"`
	Options map[string]string        `json:"options"`
	Models  map[string]opencodeModel `json:"models"`
}

// The defaults cover a gateway that publishes no hints (both are nullable
// on the wire): a flash-class output budget and a mid-size context window
// are safer than an omitted key, which opencode treats as a broken file.
const (
	defaultContextWindow   = 131072
	defaultMaxOutputTokens = 16384
)

// opencodeConfig is the whole opencode.json this tool writes. Its apiKey is
// the per-install shim secret (C3), never the gateway bearer: opencode
// would send whatever apiKey it holds as-is forever, and the gateway bearer
// expires (ADR 0040). The baseURL points at the local shim, which swaps the
// secret for a real, fresh bearer before forwarding.
type opencodeConfig struct {
	Schema string `json:"$schema"`
	// EnabledProviders is opencode's own provider allowlist. Verified
	// against opencode's config schema (https://opencode.ai/config.json,
	// "enabled_providers": "When set, ONLY these providers will be enabled.
	// All other providers will be ignored") and against the pinned
	// version's source (packages/opencode/src/provider/provider.ts at
	// v1.18.31: the final provider list keeps only ids the allowlist
	// names, applied to built-in and config-defined providers alike).
	// Naming just pystino is what makes the gateway's models the only ones
	// the picker offers — and unlike enumerating disabled_providers, it
	// stays correct when an opencode release ships a new built-in.
	// Omitted entirely when the operator opts out with
	// --allow-opencode-provider, so nothing about opencode's default
	// behaviour is claimed either way. For a machine whose policy still has
	// allowFreeModels (paired before that option was removed) it names pystino
	// and opencode, so the allowlist names both (PROTOCOL.md §6).
	EnabledProviders []string                    `json:"enabled_providers,omitempty"`
	Provider         map[string]opencodeProvider `json:"provider"`
	// Permission is opencode's static permission block, written once by
	// enroll (staticPermission). It is the LOWEST layer a session's rules
	// meet: galopin's own rules and the machine's ceiling sit above it, so a
	// stale file never decides policy (PROTOCOL.md §6).
	Permission map[string]string `json:"permission,omitempty"`
}

// modelEntries turns the gateway's catalogue into opencode's models map. It
// is the one place that decides what an entry looks like, shared by enroll
// (buildOpencodeConfig) and `models refresh`, so a refreshed file never
// differs from a freshly enrolled one. It may return an empty map: each
// caller decides what that means (enroll writes a placeholder, refresh
// refuses to touch the file).
func modelEntries(models []gatewayModel) map[string]opencodeModel {
	entries := make(map[string]opencodeModel, len(models))
	for _, m := range models {
		if m.ID == "" {
			continue
		}
		if m.Kind != "" && m.Kind != "chat" {
			continue
		}
		entry := opencodeModel{Name: m.DisplayName}
		if entry.Name == "" {
			entry.Name = m.ID
		}
		context, input, output := m.contextLimit(), 0, m.MaxOutputTokens
		if m.ContextWindow > context {
			context, input = m.ContextWindow, context
		}
		if output <= 0 {
			output = defaultMaxOutputTokens
		}
		entry.Limit = &opencodeLimit{Context: context, Input: input, Output: output}
		entry.Variants = effortVariants(m)
		if hasFeature(m.InputModalities, "image") {
			t := true
			entry.Attachment = &t
			entry.Modalities = &opencodeModalities{Input: opencodeInputModalities(m.InputModalities)}
		} else {
			// opencode 2 assumes a model with no stated modalities takes images; a
			// model the gateway does not say takes them must not claim to.
			in := opencodeInputModalities(m.InputModalities)
			if len(in) == 0 {
				in = []string{"text"}
			}
			entry.Modalities = &opencodeModalities{Input: in}
		}
		entries[m.ID] = entry
	}
	return entries
}

// buildOpencodeConfig renders the config around the shim address. Models
// come from discovery; an empty discovery yields the same placeholder the
// pasted-key installer writes, replaced once the gateway is reachable.
// Only chat models make the list: opencode is a coding agent, and an
// embedding tier in its model picker is one accidental keypress from a
// 400. Unknown limits become defaults, never omissions — opencode's
// schema rejects a model entry without both limit keys (found live).
//
// allowOpencodeProviders=false names pystino in enabled_providers, so the
// machine's opencode sees the gateway's models and nothing else: a
// built-in provider with ambient credentials (an ANTHROPIC_API_KEY in the
// environment, a logged-in Copilot) would otherwise offer models that
// bypass the gateway — its spend would never land in the caller's
// account, which the whole point of enrolling is. allowOpencodeProviders omits
// the key entirely, so every provider is on, opencode's own free models among
// them. allowFreeModels (only from an older policy; enroll passes false) widens
// the allowlist to pystino and opencode.
func buildOpencodeConfig(
	shimAddr string,
	shimSecret string,
	models []gatewayModel,
	allowOpencodeProviders bool,
	allowFreeModels bool,
) *opencodeConfig {
	entries := modelEntries(models)
	if len(entries) == 0 {
		entries["REPLACE-WITH-MODEL-ID"] = opencodeModel{
			Name:  "Replace with a model id from GET /v1/models",
			Limit: &opencodeLimit{Context: defaultContextWindow, Output: defaultMaxOutputTokens},
		}
	}
	provider := map[string]opencodeProvider{
		"pystino": {
			NPM:  "@ai-sdk/openai-compatible",
			Name: "Pystino Gateway",
			Options: map[string]string{
				"baseURL": "http://" + shimAddr + "/v1",
				"apiKey":  shimSecret,
			},
			Models: entries,
		},
	}
	if allowOpencodeProviders {
		return &opencodeConfig{Schema: "https://opencode.ai/config.json", Provider: provider}
	}
	enabled := []string{"pystino"}
	if allowFreeModels {
		enabled = append(enabled, "opencode")
	}
	return &opencodeConfig{
		Schema:           "https://opencode.ai/config.json",
		EnabledProviders: enabled,
		Provider:         provider,
	}
}

// writeOpencodeConfig persists the file atomically (R8) at 0600. It now
// carries the shim secret (C3) in options.apiKey, so it is as sensitive as
// the credentials file and gets the same treatment: everything this tool
// writes is owner-only, and a crash never leaves a half-written config.
func writeOpencodeConfig(path string, cfg *opencodeConfig) error {
	body, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	body = append(body, '\n')
	// opencode loads its config again when the file is written
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, body) {
		return nil
	}
	if err := writeFileAtomic(path, body, 0o600); err != nil {
		return fmt.Errorf("writing opencode.json: %w", err)
	}
	return nil
}
