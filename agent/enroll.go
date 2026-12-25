package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"galopin/internal/fsutil"
	"galopin/internal/policy"
	"galopin/packaging"
)

const enrollUsage = `galopin enroll — sign in and write the opencode setup.

Usage:
  galopin enroll [--issuer URL] [--gateway URL] [--client-id ID]
                [--device | --loopback] [--device-endpoint URL]
                [--group NAME | --default-group] [--output PATH]
                [--creds PATH] [--shim-port PORT] [--no-discover]
                [--allow-opencode-provider] [--connectors-only]
                [--engine opencode|goose|vibe] [--group-choice-cmd ARG ...] [--yes]

  --engine     The coding engine this machine runs: opencode (default), goose
               or vibe (Mistral Vibe; needs the pinned release, which the install
               line fetches with 'install.sh | sh -s -- --engine vibe'; enroll
               then writes galopin's own Vibe home, never ~/.vibe).
               (ADR 0110; needs the pinned goose release, which the install
               line fetches with 'install.sh | sh -s -- --engine goose').
               Recorded in the credential file, used by 'run', and kept when
               you re-enroll without the flag. With goose, enroll writes
               galopin's own goose config (never ~/.config/goose) instead of
               opencode.json; --allow-opencode-provider (which also applies to
               vibe, below), --allow-project-config and
               --no-background-subagents are opencode's and do nothing.

  --connectors-only  This machine only offers its local MCP servers (mcp.json)
               to the chat, with no coding agent. It signs in the same way but
               writes no opencode config and needs no gateway or billing group;
               a plain 'galopin run' then runs connectors-only. Without the
               flag the machine is an agent machine (opencode). See
               docs/local-connectors.md.
  --issuer     OIDC issuer where discovery lives (read from the Cerea address when missing, else prompted).
  --gateway    Gateway origin or /v1 base, e.g. https://llm.example.org
               (a bare origin gets /v1 appended; read from the Cerea address when missing, else prompted).
  --cerea      Cerea origin 'run' dials by default, e.g. https://cerea.example.org
               (optional: 'run --cerea' overrides it; unset means 'run' has
               no default and --cerea becomes required on that command).
  --client-id  OAuth client id (default opencode-enrollment: the id baked
               into both bundled IdPs, so it must match on either).
  --device     Force the device flow (headless boxes).
  --device-endpoint URL  The IdP's device authorization endpoint, when its
               discovery does not advertise one. GitLab's is derived
               (<issuer>/oauth/authorize_device) and needs no flag.
  --loopback   Force the loopback browser flow (laptops).
  --group      Preselect the billing group (else prompted when several).
  --default-group
               Bill to the person's default billing group instead — the one
               the Pystino console's group picker sets — rather than pinning
               a group here. Refuses when no default is set (the gateway
               would refuse every request). One setting then moves billing
               and the visible models for the chat and every machine
               following it; switch back with 'auth group NAME'.
  --output     Where to write opencode.json (default: opencode.json beside
               the credential file, <config-dir>/galopin/opencode.json). The
               absolute path is recorded in the credential file, so 'run'
               finds it from any directory; it is not your own opencode config.
  --creds      Where to store the refresh credential (default
               <config-dir>/galopin/credentials.json), mode 0600.
  --shim-port  Preferred local port for the serve shim (default 41871;
               bumped upward while occupied, then recorded).
  --no-discover  Skip GET /v1/models; write a placeholder models map.
  --allow-opencode-provider  Leave opencode's built-in providers enabled.
               By default the written config names pystino in
               enabled_providers, so the gateway's models are the only
               ones opencode offers; this flag omits that allowlist for
               operators who want the built-ins too.
               With --engine vibe it keeps Vibe's own built-in provider
               (Mistral, with its two default models) next to the gateway's.
               Sign in with Vibe itself ('vibe --setup'): galopin has no login
               of its own. Only the system keyring is used: galopin never
               passes on MISTRAL_API_KEY or your ~/.vibe/.env, so the key is
               never in the environment of the commands the agent runs. A
               command can still ask an unlocked keyring for it (Bash asks
               first by default). After signing in, restart 'galopin run':
               Vibe keeps a missing, rotated or signed-out key until then. A
               computer with no system keyring (some headless Linux) cannot
               use this.
               Cerea lists those models only with --allow-free-models. Usage
               is billed to your own Mistral account, not tracked by this
               deployment; personal use under Mistral's terms: do not share
               the account. Like opencode's, the flag is read on every enroll:
               a re-enroll without it turns this off. Vibe's web_search
               tool (which spends on Mistral) is off unless this and
               --allow-free-models are both on.
   --allow-project-config  Load a repo's own opencode config (default: ignored).
                By default opencode starts with OPENCODE_DISABLE_PROJECT_CONFIG=1:
                a workspace's opencode.json, .opencode/ (plugins, tools,
                commands, agents, MCP servers) and AGENTS.md/CLAUDE.md are
                not loaded, because a cloned repo can point the gateway at
                another endpoint and its plugins run as you. Opting in pins
                the gateway provider and default models over the repo's, and
                audits any attempt to change them; plugins still run as you.
                With --allow-opencode-provider the provider allowlist cannot
                be pinned (known: no guarantee).
   --no-remote-upgrade  Do not let Cerea's Upgrade button upgrade galopin on this
                computer (default: allowed, where galopin runs as its systemd
                user unit). The curl command still upgrades it by hand.
                --allow-remote-upgrade turns it back on in a re-enroll.
   --no-background-subagents  Remove the subagent tool (default: allowed).
                opencode 2 runs every subagent in the background: the call
                returns the child's session at once and the child keeps working
                after its parent turn ends, reporting back in a message the
                panel marks as automatic. While off, the subagent tool is
                denied outright (there is no foreground form to fall back to).
                --allow-background-subagents restates the default.
  --allow-auto-accept  Does nothing, and is accepted for one more release so
               existing scripts keep working. Auto-accept is gone: a session
               now has a Deny / Ask / Allow selector in the /code composer
               (new sessions start on Ask), and this machine's ceiling —
               --permission-max — is what no session can go past.
  --permission-max KEY=ACTION  The ceiling: the most KEY (edit, bash, webfetch,
               session_read, session_send, session_spawn, schedule, …) may ever be — allow, ask or deny — whatever any
               rule, session selector or "always allow" says (repeatable; default bash=ask; a list you give
               replaces that default, so --permission-max edit=ask alone leaves
               bash uncapped). Because
               bash can read opencode's server password out of its own
               environment, a ceiling that lets bash run lets a hijacked
               session widen its own rules, which is why bash asks by default.
               schedule caps the agent's schedule_create/_update/_delete/_again
               (ask: every change shows a card, even a run pausing itself;
               deny: no schedule tool works at all).
  --permission-rule KEY=ACTION  This machine's own rule for KEY (repeatable;
               default none). Applied as a session rule, so it beats the
               opencode.json written here; a session's Deny / Ask / Allow
               selector sits after it, and the ceiling still caps both.
  --safe-dir PATH  A directory outside the workspace whose contents never
               ask (repeatable; given, it REPLACES the default list: /tmp
               and the temp dir, ~/.cache/{go-build,pip,uv,pnpm,node-gyp},
               ~/go/pkg/mod, ~/.npm and ~/.local/share/pnpm — those that
               exist; never the whole ~/.cache). A safe directory is
               one the agent may write into: external_directory does not
               separate read from write, so a poisoned build cache is the
               residual risk, and the list stays short on purpose. The
               ceiling key external_directory still caps every one of them.
  --no-safe-dirs  No safe directories at all: every external_directory asks.
  --workspace-root PATH  Confine workspace.create to this path or below
               (repeatable; default unrestricted). Every occurrence is
               recorded; 'run' refuses a workspace outside all of them.
  --allow-free-models  Let 'run' list and accept models from providers
               other than the gateway's own (default: only pystino/*
               models, so spend always lands in the account this machine
               enrolled under).
  --no-files   Keep the /code explorer out of this machine's workspace files
               (default: read-only browsing, confined to each workspace, with
               secrets such as .env and private keys redacted).
  --file-deny GLOB  Also redact files matching GLOB (repeatable; a name like
               "*.secret", or a path tail like "config/prod.yml").
  --no-default-file-deny  Drop the built-in secret deny list, keeping only
               --file-deny's. The list prevents accidental exposure; it is
               not a boundary against the agent, which can read any file.
  --no-file-write  Keep the /code file browser read-only on this machine
               (default: it can open and save text files in the workspaces).
               A save replaces the file atomically and only if it did not
               change on disk since it was opened; files on the deny list
               are never written. --allow-file-write is accepted and does
               nothing (the default); 'galopin policy set --no-file-write'
               and '--allow-file-write' switch it later.
  --no-terminal  Keep the /code panel from opening a real shell on this
               machine (default: terminals ALLOWED, which means anyone who
               controls your Cerea session can run commands as you here —
               there is no model and no permission rule in the way once a
               terminal is open). --allow-terminal restates the default.
   --max-terminals N  Cap concurrently open terminals (default 8).
   --no-command-shell  Refuse slash commands whose template runs shell
                snippets, and commands whose shell cannot be checked (MCP
                prompts). Default: allowed. A command's expansion runs inside
                opencode before any permission rule is asked, so the snippets
                are code from the repo. Plain slash commands work either way.
                --allow-command-shell restates the default.
   --no-agent-tools  Install none of galopin's agent-coordination tools
                (session_list/session_read/session_spawn/session_send, and
                schedule_list/schedule_create/schedule_update/schedule_delete/schedule_again, and
                show_user) into opencode, and
                leave OPENCODE_CONFIG_DIR alone (default: installed; a read needs
                a person's approval each time unless a rule for session_read says
                allow or the session was granted it; a spawn or a send asks unless
                a rule says allow, the session was granted it, or its own word is
                Allow with the ceiling leaving the tool alone).
   --group-choice-cmd ARG
                For a program that signs in on the user's behalf (a desktop app).
                Repeat it to build a command line (first ARG is the program).
                When several billing groups exist and none is chosen, galopin
                runs that command with the default group's name (empty when none
                is set) and then every group name appended as arguments; the
                command prints the chosen name on stdout, or fails to cancel.
                Names are data: they are passed as arguments, never through a shell.
   --yes        Overwrite existing files without asking. Also never prompts for a
                billing group: with several groups it takes your default, or
                fails listing the names (choose with --group NAME).

Re-enrolling: when a credential file already exists (at --creds), its
recorded issuer, gateway, Cerea origin, client id, billing group, port
and opencode.json path are the defaults, so only the login is asked again;
a flag you pass still wins. The group is asked only when the recorded one is
no longer billable. A new machine id is minted, so Cerea shows the machine as
a new device (a coding-agent machine waits for your Confirm in the chat; a
connectors-only one is paired by itself). To pick up models added to the gateway, do NOT
re-enroll: run 'galopin models refresh'.
`

// defaultShimPort is the loopback port serve listens on. Unprivileged and
// outside the well-known ephemeral ranges a browser flow might land on, so
// enroll's own callback listener and the shim never collide.
const defaultShimPort = 41871

type enrollOptions struct {
	// cloud is set by a cloud enrolment (enroll_cloud.go): the grant Cerea gave for a one-time code.
	cloud *cloudGrant
	// mode is "agent" or "connectors" (PROTOCOL.md §10.2).
	connectorsOnly bool
	engine         string
	issuer         string
	gateway        string
	cerea          string
	clientID       string
	device         bool
	deviceEndpoint string
	loopback       bool
	group          string
	// groupRecorded marks a group taken from the existing credential file
	// rather than a flag: unlike --group it is allowed to have gone stale,
	// which falls back to the prompt instead of failing.
	groupRecorded bool
	// defaultGroup enrolls the machine to bill wherever the person's
	// default billing group points — the one the Pystino console's group
	// picker sets — instead of pinning a group here (bill_to_default in
	// credentials.json). One console setting then moves billing and model
	// visibility for the chat and every following machine at once.
	defaultGroup bool
	// groupChoiceCmd is the argv of the program that picks a billing group
	// when there are several and none was chosen (--group-choice-cmd).
	groupChoiceCmd         []string
	output                 string
	creds                  string
	shimPort               int
	discover               bool
	allowOpencodeProviders bool
	allowAutoAccept        bool
	limits                 []string // retired (ADR 0109): accepted, ignored
	deny                   []string
	permissionMax          []string
	permissionRules        []string
	safeDirs               []string
	noSafeDirs             bool
	noFiles                bool
	fileDeny               []string
	noDefaultFileDeny      bool
	allowFileWrite         bool
	noFileWrite            bool
	workspaceRoots         []string
	allowFreeModels        bool
	allowTerminal          bool
	allowCommandShell      bool
	noAgentTools           bool
	allowProjectConfig     bool
	allowBackground        bool
	noTerminal             bool
	noCommandShell         bool
	noBackground           bool
	noRemoteUpgrade        bool
	allowRemoteUpgrade     bool
	maxTerminals           int
	yes                    bool
	// set holds the flag names given on the command line. When non-nil the
	// policy is the existing one (base) with only those options changed
	// (re-enrolling keeps every setting you did not pass); nil (a test calling
	// the pieces directly) applies every option's value to a fresh policy.
	set map[string]bool
	// base is the policy already on this machine, nil on a fresh one.
	base *policy.Policy
}

// stringListFlag implements flag.Value for a flag that may be repeated
// (--workspace-root), which the stdlib flag package has no direct support
// for: each occurrence appends rather than replacing.
type stringListFlag struct{ values *[]string }

func (f stringListFlag) String() string {
	if f.values == nil {
		return ""
	}
	return strings.Join(*f.values, ",")
}

func (f stringListFlag) Set(v string) error {
	*f.values = append(*f.values, v)
	return nil
}

// newEnrollFlagSet registers every enroll flag on a fresh flag set, bound to
// opts. It is its own function so a test can read the set back:
// packaging/enroll-flags.json classifies each flag for the /code panel's enroll
// dialog, and enroll_flags_test.go fails when the two differ.
func newEnrollFlagSet(opts *enrollOptions) (fs *flag.FlagSet, noDiscover *bool) {
	fs = flagSetWithHelp("enroll", enrollUsage)
	fs.BoolVar(&opts.connectorsOnly, "connectors-only", false, "")
	fs.StringVar(&opts.engine, "engine", engineOpencode, "")
	fs.StringVar(&opts.issuer, "issuer", "", "")
	fs.StringVar(&opts.gateway, "gateway", "", "")
	fs.StringVar(&opts.cerea, "cerea", "", "")
	fs.StringVar(&opts.clientID, "client-id", "opencode-enrollment", "")
	fs.BoolVar(&opts.device, "device", false, "")
	fs.StringVar(&opts.deviceEndpoint, "device-endpoint", "", "")
	fs.BoolVar(&opts.loopback, "loopback", false, "")
	fs.StringVar(&opts.group, "group", "", "")
	fs.BoolVar(&opts.defaultGroup, "default-group", false, "")
	fs.Var(stringListFlag{&opts.groupChoiceCmd}, "group-choice-cmd", "")
	fs.StringVar(&opts.output, "output", "", "")
	fs.StringVar(&opts.creds, "creds", "", "")
	fs.IntVar(&opts.shimPort, "shim-port", defaultShimPort, "")
	// --no-discover is separate from --discover because the stdlib flag
	// package cannot negate one bool with another name on the same variable.
	noDiscover = fs.Bool("no-discover", false, "")
	fs.BoolVar(&opts.discover, "discover", true, "")
	fs.BoolVar(&opts.allowOpencodeProviders, "allow-opencode-provider", false, "")
	fs.BoolVar(&opts.allowAutoAccept, "allow-auto-accept", false, "")
	fs.Var(stringListFlag{&opts.limits}, "limit", "")
	fs.Var(stringListFlag{&opts.deny}, "deny", "")
	fs.Var(stringListFlag{&opts.permissionMax}, "permission-max", "")
	fs.Var(stringListFlag{&opts.permissionRules}, "permission-rule", "")
	fs.Var(stringListFlag{&opts.safeDirs}, "safe-dir", "")
	fs.BoolVar(&opts.noSafeDirs, "no-safe-dirs", false, "")
	fs.Var(stringListFlag{&opts.workspaceRoots}, "workspace-root", "")
	fs.BoolVar(&opts.allowFreeModels, "allow-free-models", false, "")
	fs.BoolVar(&opts.noFiles, "no-files", false, "")
	fs.Var(stringListFlag{&opts.fileDeny}, "file-deny", "")
	fs.BoolVar(&opts.noDefaultFileDeny, "no-default-file-deny", false, "")
	fs.BoolVar(&opts.allowFileWrite, "allow-file-write", false, "")
	fs.BoolVar(&opts.noFileWrite, "no-file-write", false, "")
	// Terminals, the command shell and background subagents are on by default;
	// the --allow-* spellings stay accepted (they now restate the default) so a
	// command printed by an older panel still enrolls, and --no-* turns each off.
	fs.BoolVar(&opts.allowTerminal, "allow-terminal", true, "")
	fs.BoolVar(&opts.allowCommandShell, "allow-command-shell", true, "")
	fs.BoolVar(&opts.noTerminal, "no-terminal", false, "")
	fs.BoolVar(&opts.noCommandShell, "no-command-shell", false, "")
	fs.BoolVar(&opts.noBackground, "no-background-subagents", false, "")
	fs.BoolVar(&opts.noRemoteUpgrade, "no-remote-upgrade", false, "")
	fs.BoolVar(&opts.allowRemoteUpgrade, "allow-remote-upgrade", true, "")
	fs.BoolVar(&opts.noAgentTools, "no-agent-tools", false, "")
	fs.BoolVar(&opts.allowProjectConfig, "allow-project-config", false, "")
	fs.BoolVar(&opts.allowBackground, "allow-background-subagents", true, "")
	fs.IntVar(&opts.maxTerminals, "max-terminals", policy.DefaultMaxTerminals, "")
	fs.BoolVar(&opts.yes, "yes", false, "")
	return fs, noDiscover
}

func runEnroll(args []string) error {
	opts := enrollOptions{}
	fs, noDiscover := newEnrollFlagSet(&opts)
	if err := fs.Parse(args); err != nil {
		return err
	}
	// The Cerea address may come first or last: 'galopin enroll <url> [flags]'.
	// The flag package stops at the first non-flag, so parse the rest again.
	var positional []string
	for fs.NArg() > 0 {
		positional = append(positional, fs.Arg(0))
		if err := fs.Parse(fs.Args()[1:]); err != nil {
			return err
		}
	}
	if *noDiscover {
		opts.discover = false
	}
	if len(positional) > 1 {
		return fmt.Errorf("unexpected arguments: %s (one Cerea address is expected)", strings.Join(positional[1:], " "))
	}
	if opts.device && opts.loopback {
		return fmt.Errorf("--device and --loopback conflict: pick one flow")
	}
	if !validEngine(opts.engine) {
		if _, rejected := engineRejected[opts.engine]; rejected {
			return fmt.Errorf("--engine %q: %v", opts.engine, engineRefusal(opts.engine))
		}
		return fmt.Errorf("--engine %q: want %q, %q or %q", opts.engine, engineOpencode, engineGoose, engineVibe)
	}
	set := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { set[f.Name] = true })
	if len(positional) == 1 {
		if set["cerea"] && opts.cerea != positional[0] {
			return fmt.Errorf("--cerea %s and the address %s differ: give one", opts.cerea, positional[0])
		}
		opts.cerea = positional[0]
		set["cerea"] = true
	}
	opts.set = set
	// A bad permission flag fails now, not after the person has signed in.
	if _, err := enrollPolicy(&opts); err != nil {
		return err
	}
	if opts.creds == "" {
		path, err := resolveDefaultCredsPath()
		if err != nil {
			return err
		}
		opts.creds = path
	}
	// Pairing again under a running agent would swap its credential out from
	// under it (and leave two galopins refreshing different tokens).
	unlockInstance, err := lockInstanceFor(opts.creds, "enroll", 0)
	if err != nil {
		return fmt.Errorf("%w -- enroll replaces its credential, so stop the agent first, then enroll again", err)
	}
	defer unlockInstance()
	if set["group"] && set["default-group"] {
		return fmt.Errorf("--group and --default-group conflict: pin one group, or follow your Pystino default")
	}
	if applyRecordedDefaults(&opts, set) {
		fmt.Fprintf(os.Stderr, "note: re-enrolling: using the settings recorded in %s where you gave no flag.\n", opts.creds)
	}
	var confirm func(string) bool
	if opts.yes {
		confirm = func(string) bool { return true }
	} else {
		confirm = confirmYesNo
	}
	if err := fillFromCerea(&http.Client{Timeout: 8 * time.Second}, &opts, set, confirm); err != nil {
		return err
	}
	if err := reconcileBillingMode(&opts, set); err != nil {
		return err
	}
	if opts.connectorsOnly && set["engine"] && opts.engine != engineOpencode {
		return fmt.Errorf("--connectors-only runs no coding agent: it conflicts with --engine %s", opts.engine)
	}
	return enroll(context.Background(), &opts)
}

// defaultEnrollClientID is the --client-id default: the id baked into both bundled IdPs.
const defaultEnrollClientID = "opencode-enrollment"

// cereaEnrollFacts is what Cerea's public GET <base>/galopin/enroll.json says about the deployment:
// public facts only, never a secret.
type cereaEnrollFacts struct {
	Issuer   string `json:"issuer"`
	Gateway  string `json:"gateway"`
	ClientID string `json:"clientId"`
	// Flow is "device" or "loopback" when the deployment fixes how machines sign in; empty is auto.
	Flow string `json:"flow"`
}

// fillFromCerea completes what the command line and the recorded credentials left open from the
// Cerea the person named: the OIDC issuer, the gateway (not for a connectors machine) and the
// machine's OAuth client id. A flag, or a recorded value, always wins; when Cerea cannot be asked
// (an older Cerea, no network) nothing is filled and enroll prompts as before.
//
// What Cerea says is only used with care, because it decides where the person signs in:
//   - Cerea is asked over https only (a loopback address excepted), and a redirect to another origin
//     is refused;
//   - the issuer and the gateway must be https URLs (loopback excepted);
//   - the values it will use are printed, and when the issuer or the gateway is not on Cerea's own
//     registrable domain the person is asked to confirm (y/N) before anything is used.
//
// confirm answers a y/N question; a nil confirm (or --yes in the caller) is the caller's choice.
func fillFromCerea(client *http.Client, opts *enrollOptions, set map[string]bool, confirm func(prompt string) bool) error {
	needClient := !set["client-id"] && opts.clientID == defaultEnrollClientID
	needFlow := !set["device"] && !set["loopback"] && !opts.device && !opts.loopback
	needIssuer := opts.issuer == ""
	needGateway := !opts.connectorsOnly && opts.gateway == ""
	if opts.cerea == "" || !(needIssuer || needGateway || needClient || needFlow) {
		return nil
	}
	base, err := url.Parse(strings.TrimSuffix(opts.cerea, "/"))
	if err != nil || base.Host == "" || !secureURL(base) {
		fmt.Fprintf(os.Stderr, "note: not asking %s for its sign-in settings (it needs an https address); you will be asked for what is missing.\n", opts.cerea)
		return nil
	}
	c := *client
	c.CheckRedirect = sameOriginRedirects(base)
	resp, err := c.Get(base.String() + "/galopin/enroll.json")
	if err != nil {
		fmt.Fprintf(os.Stderr, "note: could not ask %s for its sign-in settings (%v); you will be asked for what is missing.\n", base, err)
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var facts cereaEnrollFacts
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&facts); err != nil {
		return nil
	}
	issuer, gateway, clientID := "", "", ""
	if needIssuer && facts.Issuer != "" {
		if !secureURLString(facts.Issuer) {
			fmt.Fprintf(os.Stderr, "note: %s sent an issuer that is not an https address; ignoring it.\n", base.Host)
		} else {
			issuer = facts.Issuer
		}
	}
	if needGateway && facts.Gateway != "" {
		if !secureURLString(facts.Gateway) {
			fmt.Fprintf(os.Stderr, "note: %s sent a gateway that is not an https address; ignoring it.\n", base.Host)
		} else {
			gateway = facts.Gateway
		}
	}
	if needClient && facts.ClientID != "" {
		clientID = facts.ClientID
	}
	flow := ""
	if needFlow && (facts.Flow == "device" || facts.Flow == "loopback") {
		flow = facts.Flow
	}
	if issuer == "" && gateway == "" && clientID == "" && flow == "" {
		return nil
	}
	fmt.Fprintf(os.Stderr, "Using the sign-in settings %s gave:\n", base.Host)
	if issuer != "" {
		fmt.Fprintf(os.Stderr, "  issuer:  %s\n", issuer)
	}
	if gateway != "" {
		fmt.Fprintf(os.Stderr, "  gateway: %s\n", gateway)
	}
	if clientID != "" {
		fmt.Fprintf(os.Stderr, "  client:  %s\n", clientID)
	}
	if flow != "" {
		fmt.Fprintf(os.Stderr, "  sign-in: %s flow\n", flow)
	}
	var elsewhere []string
	for _, raw := range []string{issuer, gateway} {
		if raw == "" {
			continue
		}
		if u, err := url.Parse(raw); err == nil && registrableDomain(u.Hostname()) != registrableDomain(base.Hostname()) {
			elsewhere = append(elsewhere, u.Hostname())
		}
	}
	if len(elsewhere) > 0 {
		prompt := fmt.Sprintf("%s is not on %s's own domain. Sign in there? [y/N] ", strings.Join(elsewhere, " and "), registrableDomain(base.Hostname()))
		if confirm == nil || !confirm(prompt) {
			return fmt.Errorf("not using sign-in settings from another domain (%s); pass --issuer and --gateway yourself if they are right", strings.Join(elsewhere, ", "))
		}
	}
	if issuer != "" {
		opts.issuer = issuer
	}
	if gateway != "" {
		opts.gateway = gateway
	}
	if clientID != "" {
		opts.clientID = clientID
	}
	// A flag always wins: the deployment's flow only fills in when neither was given.
	switch flow {
	case "device":
		opts.device = true
	case "loopback":
		opts.loopback = true
	}
	return nil
}

// secureURL is an https URL, or an http one on a loopback address (a development stack).
func secureURL(u *url.URL) bool {
	return u.Scheme == "https" || (u.Scheme == "http" && isLoopbackHost(u.Hostname()))
}

func secureURLString(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Host != "" && secureURL(u)
}

// twoLevelSuffixes are suffixes under which the registrable domain has three labels. A short list
// of the common ones, not the public suffix list: a miss only makes the check ask more often.
var twoLevelSuffixes = map[string]bool{
	"co.uk": true, "org.uk": true, "ac.uk": true, "gov.uk": true, "com.au": true, "net.au": true,
	"org.au": true, "co.nz": true, "co.jp": true, "co.in": true, "com.br": true, "com.cn": true,
	"co.za": true, "com.mx": true, "github.io": true, "gitlab.io": true, "vercel.app": true,
	"netlify.app": true, "pages.dev": true, "herokuapp.com": true, "appspot.com": true,
	"azurewebsites.net": true, "cloudfront.net": true, "ngrok.io": true, "trycloudflare.com": true,
}

// registrableDomain is the part of a host a person can own: example.org for idp.example.org. An IP
// address or a single label is its own.
func registrableDomain(host string) string {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if net.ParseIP(host) != nil {
		return host
	}
	labels := strings.Split(host, ".")
	if len(labels) <= 2 {
		return host
	}
	n := 2
	if twoLevelSuffixes[strings.Join(labels[len(labels)-2:], ".")] {
		n = 3
	}
	return strings.Join(labels[len(labels)-n:], ".")
}

// confirmYesNo asks a y/N question on the terminal; no answer, or an unreadable input, is no.
func confirmYesNo(prompt string) bool {
	answer, err := promptLine(prompt)
	if err != nil {
		return false
	}
	switch strings.ToLower(answer) {
	case "y", "yes":
		return true
	}
	return false
}

// reconcileBillingMode settles the billing mode once the recorded defaults
// are in: an explicit flag wins over the file, the two flags together were
// refused in runEnroll, and a file recording both is a contradiction this
// command will not guess out of.
func reconcileBillingMode(opts *enrollOptions, set map[string]bool) error {
	if set["default-group"] {
		opts.group, opts.groupRecorded = "", false
		opts.defaultGroup = true
		return nil
	}
	if set["group"] {
		opts.defaultGroup = false
		return nil
	}
	if opts.defaultGroup && opts.group != "" {
		return fmt.Errorf("%s records both a pinned group and bill_to_default: re-enroll with --group or --default-group to say which", opts.creds)
	}
	return nil
}

// applyRecordedDefaults fills every option the person did not pass from the
// credential file already at opts.creds, so a re-enroll asks for nothing but
// the login. The file is read leniently (not loadCredentials): a revoked
// machine has had its tokens cleared, and re-enrolling is exactly what it does
// next. set holds the flag names given on the command line; those win.
// Reports whether a file was found.
func applyRecordedDefaults(opts *enrollOptions, set map[string]bool) bool {
	body, err := os.ReadFile(opts.creds)
	if err != nil {
		return false
	}
	var rec credentials
	if json.Unmarshal(body, &rec) != nil {
		return false
	}
	fill := func(flagName string, dst *string, recorded string) {
		if !set[flagName] && *dst == "" {
			*dst = recorded
		}
	}
	// Enrolling with another Cerea (pairing the machine somewhere else): the
	// recorded issuer, gateway, client id and billing group belong to the old
	// deployment, so they are not carried over and the new Cerea's own facts
	// (/galopin/enroll.json) are used instead. Local settings still carry over.
	other := opts.cerea != "" && rec.CereaOrigin != "" && !sameCereaOrigin(opts.cerea, rec.CereaOrigin)
	if !other {
		fill("issuer", &opts.issuer, rec.Issuer)
		fill("gateway", &opts.gateway, rec.Gateway)
	}
	fill("cerea", &opts.cerea, rec.CereaOrigin)
	fill("output", &opts.output, rec.OpencodeConfig)
	if !set["engine"] && validEngine(rec.Engine) && rec.Engine != "" {
		opts.engine = rec.Engine
	}
	if !other && !set["client-id"] && rec.ClientID != "" {
		opts.clientID = rec.ClientID
	}
	if !set["shim-port"] && rec.ShimPort != 0 {
		opts.shimPort = rec.ShimPort
	}
	if other {
		return true
	}
	if !set["group"] && rec.Group != "" {
		opts.group = rec.Group
		opts.groupRecorded = true
	}
	// The billing mode rides along like the group: a re-enroll of a
	// machine that follows the console default keeps following it.
	if !set["default-group"] && rec.BillToDefault {
		opts.defaultGroup = true
	}
	return true
}

func enroll(ctx context.Context, opts *enrollOptions) error {
	// A connectors machine (PROTOCOL.md §10.2) takes the same sign-in and
	// credential, and nothing of opencode: no config, no gateway, no group.
	connectors := opts.connectorsOnly
	var err error
	goose := !connectors && opts.engine == engineGoose
	vibe := !connectors && opts.engine == engineVibe
	if goose || vibe {
		// goose and Vibe have their own configs (goose_engine.go, vibe_engine.go),
		// written under the state directory: no opencode.json.
		opts.output = ""
	} else if !connectors {
		// The opencode.json lives beside the credentials unless --output says
		// otherwise, and its absolute path is what gets recorded for 'run'.
		if opts.output == "" {
			opts.output = defaultOpencodeConfigPath(opts.creds)
		}
		outputAbs, err := filepath.Abs(opts.output)
		if err != nil {
			return fmt.Errorf("resolving --output: %w", err)
		}
		opts.output = outputAbs
	} else {
		opts.output = ""
	}
	issuer := opts.issuer
	if issuer == "" {
		answer, err := promptRequired("OIDC issuer URL (where discovery lives): ")
		if err != nil {
			return err
		}
		issuer = answer
	}
	issuer = strings.TrimSuffix(issuer, "/")

	gateway := ""
	if !connectors {
		gateway, err = normalizeGateway(opts.gateway)
		if err != nil {
			return err
		}
	}

	doc, err := fetchDiscovery(ctx, issuer)
	if err != nil {
		return err
	}

	if err := applyDeviceEndpointOverride(doc, opts.deviceEndpoint); err != nil {
		return err
	}
	useDevice, err := selectFlow(doc, opts.device, opts.loopback)
	if err != nil {
		return err
	}
	if useDevice && doc.DeviceEndpointDerived {
		fmt.Fprintf(os.Stderr, "note: the identity provider does not advertise a device endpoint; using %s (GitLab's). Pass --device-endpoint to name another.\n",
			doc.DeviceAuthorizationEndpoint)
	}
	if scope, dropped := requestScopes(doc); len(dropped) > 0 {
		fmt.Fprintf(os.Stderr, "note: the identity provider does not list the scope(s) %s; asking for %q instead.\n",
			strings.Join(dropped, ", "), scope)
	}
	if useDevice {
		fmt.Fprintln(os.Stderr, deviceFlowAnnouncement(doc))
	}
	tokens, err := signIn(ctx, doc, opts.clientID, useDevice, defaultDeviceHooks())
	if err != nil {
		return err
	}

	return finishEnroll(ctx, opts, issuer, gateway, doc, tokens)
}

// finishEnroll is everything after the sign-in: the billing group, model discovery, the
// credential file and the engine's config, the machine's policy and its machine id. A cloud
// enrolment (enroll_cloud.go) reaches it with the tokens Cerea's one-time exchange gave, never
// an IdP sign-in.
func finishEnroll(ctx context.Context, opts *enrollOptions, issuer, gateway string, doc *discovery, tokens *tokenSet) error {
	connectors := opts.connectorsOnly
	goose := !connectors && opts.engine == engineGoose
	vibe := !connectors && opts.engine == engineVibe
	var err error
	group := ""
	if connectors {
		// No gateway, no billing group.
	} else if opts.cloud != nil {
		// A cloud environment follows the user's default billing group, like a machine enrolled with
		// --default-group; there is no one to ask, and the gateway answers for a user without one.
		opts.defaultGroup = true
	} else if opts.defaultGroup {
		if err := requireDefaultGroup(ctx, gateway, tokens.AccessToken); err != nil {
			return err
		}
	} else {
		group, err = pickGroup(ctx, gateway, tokens.AccessToken, opts.group, opts.groupRecorded, groupChoice{cmd: opts.groupChoiceCmd, nonInteractive: opts.yes || !stdinInteractive()})
		if err != nil {
			return err
		}
	}

	var models []gatewayModel
	if opts.discover && !connectors {
		// After pickGroup on purpose: the chosen group is what the listing
		// must be filtered by, or enroll writes the default group's models.
		models = fetchModels(ctx, gateway, tokens.AccessToken, group)
		if len(models) == 0 {
			fmt.Fprintln(os.Stderr, "warning: model discovery failed; writing a placeholder models map — replace it with ids from GET /v1/models once reachable.")
		} else {
			fmt.Fprintf(os.Stderr, "discovered %d model(s) via GET %s/models\n", len(models), gateway)
		}
	}

	var shimAddr, shimSecret string
	var shimPort int
	if !connectors {
		shimAddr, shimPort, err = pickShimAddr(opts.shimPort)
		if err != nil {
			return err
		}

		// C3: a fresh per-install secret every enroll, never reused across
		// machines or re-enrollments — opencode's config and this one gateway
		// bearer are the only two places it is ever written.
		shimSecret, err = randomHex(32)
		if err != nil {
			return fmt.Errorf("minting shim secret: %w", err)
		}
	}

	if err := confirmOverwrite(opts.output, opts.creds, opts.yes); err != nil {
		return err
	}

	creds := &credentials{
		Issuer:             issuer,
		TokenEndpoint:      doc.TokenEndpoint,
		RevocationEndpoint: doc.RevocationEndpoint,
		ClientID:           opts.clientID,
		Gateway:            gateway,
		Group:              group,
		BillToDefault:      opts.defaultGroup,
		RefreshToken:       tokens.RefreshToken,
		AccessToken:        tokens.AccessToken,
		ExpiresIn:          tokens.ExpiresIn,
		ObtainedAt:         time.Now().Unix(),
		ShimPort:           shimPort,
		ShimSecret:         shimSecret,
		CereaOrigin:        strings.TrimSuffix(opts.cerea, "/"),
		OpencodeConfig:     opts.output,
	}
	if connectors {
		creds.Mode = modeConnectors
	}
	if goose {
		creds.Engine = engineGoose
	}
	if vibe {
		creds.Engine = engineVibe
	}
	// The machine's own veto (PROTOCOL.md §4): written once here, never
	// writable over the link. `run` loads it from the same directory as
	// the credential file.
	// Re-enrolling keeps every setting already on this machine except the
	// options passed (policy.json is read, not rebuilt). Computed before anything is
	// written: the engine's config depends on it (--allow-opencode-provider on Vibe).
	if opts.set != nil && opts.base == nil {
		switch existing, err := policy.Load(policyPathFor(opts.creds)); {
		case err != nil:
			return fmt.Errorf("the policy already on this machine cannot be read (%v): fix it, or run 'galopin reset' first", err)
		case fileExists(policyPathFor(opts.creds)):
			opts.base = &existing
		}
	}
	pol, err := enrollPolicy(opts)
	if err != nil {
		return err
	}
	// Only a Vibe machine records the choice (opencode keeps it in its opencode.json, and
	// the other engines have no built-in providers to keep).
	if !vibe {
		pol.AllowEngineProviders = false
	}
	// Read before the file is overwritten: adding coding agents to a connectors-only pairing keeps
	// the machine id (see keepsMachineID).
	keepID := !connectors && opts.cloud == nil && keepsMachineID(opts.creds, creds)
	if err := saveCredentials(opts.creds, creds); err != nil {
		return err
	}
	if connectors {
		return finishConnectorsEnroll(opts)
	}
	if goose {
		if err := writeGooseEngineConfig(gooseRootFor(opts.creds), creds, models); err != nil {
			return err
		}
	} else if vibe {
		if err := writeVibeEngineConfigWith(vibeHomeFor(opts.creds), creds, models, pol.AllowEngineProviders, pol.AllowFreeModels); err != nil {
			return err
		}
	} else {
		ocConfig := buildOpencodeConfig(shimAddr, shimSecret, models, opts.allowOpencodeProviders, opts.allowFreeModels)
		ocConfig.Permission = staticPermission()
		if err := writeOpencodeConfig(opts.output, ocConfig); err != nil {
			return err
		}
	}

	if pol.Terminal == policy.TerminalAllowed {
		fmt.Fprintln(os.Stderr, "warning: terminals are on: the /code panel can open a remote shell here, outside every permission rule (--no-terminal turns them off).")
	}
	if err := policy.Save(policyPathFor(opts.creds), pol); err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, filesPolicySummary(pol))
	fmt.Fprintln(os.Stderr, fileWritePolicySummary(pol))
	fmt.Fprintln(os.Stderr, terminalPolicySummary(pol))
	fmt.Fprintln(os.Stderr, commandShellPolicySummary(pol))
	fmt.Fprintln(os.Stderr, agentToolsPolicySummary(pol))
	fmt.Fprintln(os.Stderr, projectConfigPolicySummary(pol, opts.allowOpencodeProviders))
	fmt.Fprintln(os.Stderr, backgroundSubagentsPolicySummary(pol))
	fmt.Fprintln(os.Stderr, remoteUpgradePolicySummary(pol))
	fmt.Fprintln(os.Stderr, permissionPolicySummary(pol))
	if opts.base != nil {
		fmt.Fprintln(os.Stderr, "note: re-enrolled: the settings already on this machine were kept except the options you passed ('galopin reset' returns the policy to the defaults).")
	}
	// opencode loads the user's own global config into every session, so a
	// model pinned there outside Pystino would bypass this gateway (or break
	// background results once the provider is unreachable). Warn now, while
	// the files can still be fixed; run reports them again at every start.
	if !goose && !vibe {
		for _, p := range scanModelPins(opts.allowFreeModels) {
			fmt.Fprintf(os.Stderr, "warning: %s\n", p.Warning())
		}
	}
	if opts.allowAutoAccept {
		fmt.Fprintln(os.Stderr, "warning: --allow-auto-accept does nothing any more: auto-accept was replaced by the Deny / Ask / Allow selector in the /code composer. Nothing was written for it; drop the flag.")
	}
	// Enrolling is a new identity for Cerea too: a fresh machine id means the
	// machine appears as a new pending device to confirm, and a machine revoked
	// in the panel can come back at all (its old id is refused for good).
	// 'run' keeps its state next to the credentials by default.
	if opts.cloud != nil {
		// Cerea named this machine when it minted the code: the same id, so its row is the one
		// Cerea already holds as paired.
		_ = os.Remove(filepath.Join(filepath.Dir(opts.creds), revokedMarkerFileName))
		if err := fsutil.WriteFileAtomic(filepath.Join(filepath.Dir(opts.creds), machineIDFileName), []byte(opts.cloud.MachineID+"\n"), 0o600); err != nil {
			return fmt.Errorf("recording the machine id: %w", err)
		}
		// The environment's one starting workspace (once; see createDefaultWorkspace).
		if err := createDefaultWorkspace(opts.creds, pol.WorkspaceRoots); err != nil {
			fmt.Fprintf(os.Stderr, "warning: the default workspace was not created (%v): add one in the panel\n", err)
		}
	} else if keepID {
		fmt.Fprintln(os.Stderr, "note: this computer keeps its machine id: Cerea sees the same computer, now with coding agents, and asks you to confirm it under Computers.")
	} else if _, err := rotateMachineID(filepath.Dir(opts.creds)); err != nil {
		return fmt.Errorf("minting a new machine id: %w", err)
	}

	if goose {
		fmt.Fprintf(os.Stderr, "wrote galopin's goose config under %s (provider galopin via local proxy %s; never ~/.config/goose) and credentials %s\n", gooseRootFor(opts.creds), shimAddr, opts.creds)
		fmt.Fprintf(os.Stderr, "engine: goose %s. %s\n", packaging.GooseVersion(), gooseInstalledNote())
		fmt.Fprintf(os.Stderr, "'galopin goose setup' also points your own goose (Desktop, CLI, editor extension) at the same proxy.\n")
	} else if vibe {
		fmt.Fprintf(os.Stderr, "wrote galopin's Mistral Vibe config under %s (provider galopin via local proxy %s; never ~/.vibe) and credentials %s\n", vibeHomeFor(opts.creds), shimAddr, opts.creds)
		fmt.Fprintf(os.Stderr, "engine: Mistral Vibe %s. %s\n", packaging.VibeVersion(), vibeInstalledNote())
		if pol.AllowEngineProviders {
			fmt.Fprintln(os.Stderr, "Vibe's own providers: kept. Vibe's built-in Mistral models are listed next to the gateway's (Cerea shows them only with --allow-free-models). Sign in with Vibe itself ('vibe --setup'; it needs a system keyring), then restart 'galopin run'; usage is billed to your own Mistral account, not to this deployment (personal use under Mistral's terms: do not share the account).")
		}
	} else {
		fmt.Fprintf(os.Stderr, "wrote opencode config %s (provider pystino via local proxy %s) and credentials %s\n", opts.output, shimAddr, opts.creds)
		fmt.Fprintf(os.Stderr, "'galopin run' finds the opencode config through the credentials, from any directory.\n")
	}
	fmt.Fprintf(os.Stderr, "%s\n", billingStartupLine(creds))
	fmt.Fprintf(os.Stderr, "next: run 'galopin run', then confirm this machine in the chat's /code panel.\n")
	fmt.Fprintf(os.Stderr, "      (for opencode on its own without the panel, 'galopin serve' runs just the local gateway proxy.)\n")
	fmt.Fprintf(os.Stderr, "usage is billed to the billing group above; see it in the console.\n")
	return nil
}

// normalizeGateway accepts an origin or a /v1 base and returns the /v1 base.
// Users paste whatever the console shows them; a missing /v1 would otherwise
// send chat completions at the wrong path, and a trailing slash would double
// one onto every request the shim forwards.
func normalizeGateway(raw string) (string, error) {
	if raw == "" {
		answer, err := promptRequired("Gateway origin or /v1 base (e.g. https://llm.example.org): ")
		if err != nil {
			return "", err
		}
		raw = answer
	}
	raw = strings.TrimSuffix(strings.TrimSpace(raw), "/")
	if !strings.HasPrefix(raw, "http://") && !strings.HasPrefix(raw, "https://") {
		return "", fmt.Errorf("gateway must be an absolute http(s) URL: %s", raw)
	}
	if !strings.HasSuffix(raw, "/v1") {
		raw += "/v1"
		fmt.Fprintf(os.Stderr, "note: using %s (/v1 appended)\n", raw)
	}
	return raw, nil
}

// signIn runs the chosen flow and refuses a result no machine can live on: a
// token response with no refresh token. An IdP that does not list
// offline_access may still issue one (it was asked for without the scope), so
// this checks what came back rather than what discovery promised.
func signIn(ctx context.Context, doc *discovery, clientID string, useDevice bool, hooks deviceFlowHooks) (*tokenSet, error) {
	var tokens *tokenSet
	var err error
	if useDevice {
		tokens, err = runDeviceFlowWithHooks(ctx, doc, clientID, hooks)
	} else {
		tokens, err = runLoopbackFlow(ctx, doc, clientID)
	}
	if err != nil {
		return nil, err
	}
	if tokens.RefreshToken == "" {
		scope, _ := requestScopes(doc)
		return nil, noRefreshTokenError(slices.Contains(strings.Fields(scope), "offline_access"), clientID)
	}
	return tokens, nil
}

// deviceFlowAnnouncement is the line printed when the device flow is used: a missing browser, or, for
// GitLab on a machine that has one, why the browser flow is not tried.
func deviceFlowAnnouncement(doc *discovery) string {
	if doc.DeviceEndpointDerived && hasDisplay() {
		return "signing in with the device code flow (a GitLab application cannot register a loopback redirect on an ephemeral port; --loopback forces it)."
	}
	return "no usable browser here — signing in with the device code flow."
}

// selectFlow picks device vs loopback. Explicit flags win; otherwise a GitLab issuer (its device
// endpoint is derived, not advertised) means the device flow, a display plus an authorization
// endpoint means loopback, and headless means the device flow — which then requires the IdP to
// advertise its endpoint.
func selectFlow(doc *discovery, forceDevice, forceLoopback bool) (bool, error) {
	switch {
	case forceDevice:
		if doc.DeviceAuthorizationEndpoint == "" {
			return false, fmt.Errorf("device flow requested but discovery names no device authorization endpoint: pass --device-endpoint URL")
		}
		return true, nil
	case forceLoopback:
		if doc.AuthorizationEndpoint == "" {
			return false, fmt.Errorf("loopback flow requested but discovery names no authorization endpoint")
		}
		return false, nil
	case doc.DeviceEndpointDerived && doc.DeviceAuthorizationEndpoint != "":
		// GitLab (no advertised device endpoint, derived): a GitLab application accepts only the redirect
		// URIs registered on it exactly, and the loopback flow uses an ephemeral port, so it can never
		// match, with or without a browser. --loopback still forces it.
		return true, nil
	case hasDisplay() && doc.AuthorizationEndpoint != "":
		return false, nil
	case doc.DeviceAuthorizationEndpoint != "":
		return true, nil
	case doc.AuthorizationEndpoint != "":
		return false, fmt.Errorf("no display detected and no device endpoint advertised: pass --device-endpoint URL if the identity provider has one, or re-run with --loopback on a machine with a browser")
	default:
		return false, fmt.Errorf("discovery names neither an authorization nor a device endpoint")
	}
}

// groupChoice says how pickGroup may settle several groups with no flag.
type groupChoice struct {
	cmd            []string // --group-choice-cmd
	nonInteractive bool     // --yes, or stdin is not a terminal: never prompt
}

// stdinInteractive reports whether stdin is a terminal a person can type at
// (a pipe, a file and /dev/null are not).
func stdinInteractive() bool {
	st, err := os.Stdin.Stat()
	if err != nil || st.Mode()&os.ModeCharDevice == 0 {
		return false
	}
	if null, err := os.Stat(os.DevNull); err == nil && os.SameFile(st, null) {
		return false
	}
	return true
}

// runGroupChoiceCmd asks the --group-choice-cmd program to pick: argv is the
// command, then the default's name (empty for none), then every group name.
// No shell is involved, so a name cannot inject anything. The answer must be
// one of the names.
func runGroupChoiceCmd(ctx context.Context, argv []string, defName string, groups []billableGroup) (string, error) {
	args := append(append([]string{}, argv[1:]...), defName)
	for _, g := range groups {
		args = append(args, g.Name)
	}
	cmd := exec.CommandContext(ctx, argv[0], args...)
	cmd.Stdin = nil
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("no billing group was chosen")
	}
	picked := strings.TrimSpace(out.String())
	for _, g := range groups {
		if g.Name == picked {
			return picked, nil
		}
	}
	return "", fmt.Errorf("no billing group was chosen")
}

// pickGroup resolves the x-bill-to value: a name, per the gateway's rule
// (ADR 0061). An explicit --group must be a current membership (verified
// against the live list, not trusted blind); several groups without a flag
// prompt; one group is taken silently but reported.
//
// recorded marks a preselect that came from the previous enrollment, not a
// flag: when it is no longer billable the person is asked instead of failing.
func pickGroup(ctx context.Context, gateway, accessToken, preselect string, recorded bool, ch groupChoice) (string, error) {
	groups, err := fetchGroups(ctx, gateway, accessToken)
	if err != nil {
		return "", err
	}
	names := make([]string, len(groups))
	for i, g := range groups {
		names[i] = g.Name
		if g.IsDefault {
			names[i] += " (default)"
		}
	}
	if preselect != "" {
		for _, g := range groups {
			if g.Name == preselect {
				return g.Name, nil
			}
		}
		if !recorded {
			return "", fmt.Errorf("group %q is not billable for this user (choices: %s)", preselect, strings.Join(names, ", "))
		}
		fmt.Fprintf(os.Stderr, "note: the recorded billing group %q is no longer billable for this user.\n", preselect)
	}
	if len(groups) == 1 {
		fmt.Fprintf(os.Stderr, "billing group: %s (only one available)\n", groups[0].Name)
		return groups[0].Name, nil
	}
	def, hasDefault := 0, false
	for i, g := range groups {
		if g.IsDefault {
			def, hasDefault = i, true
		}
	}
	switch {
	case len(ch.cmd) > 0:
		defName := ""
		if hasDefault {
			defName = groups[def].Name
		}
		return runGroupChoiceCmd(ctx, ch.cmd, defName, groups)
	case ch.nonInteractive:
		// Never read stdin here: a program that drives enroll has none, and
		// the read would fail with a bare EOF.
		if hasDefault {
			fmt.Fprintf(os.Stderr, "billing group: %s (your default; several are available)\n", groups[def].Name)
			return groups[def].Name, nil
		}
		return "", fmt.Errorf("you can bill to several groups and have no default set: choose one with --group NAME, or set a default in the Pystino console's group picker (choices: %s)", strings.Join(names, ", "))
	}
	fmt.Fprintln(os.Stderr, "billable groups:")
	choice, err := promptChoice(fmt.Sprintf("pick a billing group [1-%d, default %d]: ", len(groups), def+1), names, def)
	if err != nil {
		return "", err
	}
	return groups[choice].Name, nil
}

// requireDefaultGroup refuses a follow-default enrollment when the person
// has no default billing group set in the console: the gateway would then
// refuse every request with "No billing group is set for this key or user",
// and enroll would have written a machine that cannot spend. The resolved
// default is reported so the enrollment says what it is following.
func requireDefaultGroup(ctx context.Context, gateway, accessToken string) error {
	groups, err := fetchGroups(ctx, gateway, accessToken)
	if err != nil {
		return err
	}
	for _, g := range groups {
		if g.IsDefault {
			fmt.Fprintf(os.Stderr, "billing group: follows your Pystino default (currently %s)\n", g.Name)
			return nil
		}
	}
	return fmt.Errorf("you have no default billing group set — pick one in the Pystino console's group picker, or pin one here with --group; the gateway would refuse every request with \"No billing group is set for this key or user\"")
}

// pickShimAddr finds the loopback address serve will listen on: the
// preferred port when free, else the next free one up. Binding here (and
// closing) only probes — serve binds it for real — so a fully busy range
// errors loudly instead of writing a config at a dead address.
func pickShimAddr(preferred int) (string, int, error) {
	for port := preferred; port < preferred+100; port++ {
		addr := fmt.Sprintf("127.0.0.1:%d", port)
		listener, err := net.Listen("tcp", addr)
		if err != nil {
			continue
		}
		_ = listener.Close()
		if port != preferred {
			fmt.Fprintf(os.Stderr, "note: port %d busy, using %s for the shim\n", preferred, addr)
		}
		return addr, port, nil
	}
	return "", 0, fmt.Errorf("no free port near %d for the serve shim", preferred)
}

// confirmOverwrite guards the two files enroll writes. --yes (or a
// non-terminal stdin answering yes) skips the question; anything else aborts
// rather than merging into files it did not create.
func confirmOverwrite(output, creds string, yes bool) error {
	targets := []string{}
	for _, path := range []string{output, creds} {
		if _, err := os.Stat(path); err == nil {
			targets = append(targets, path)
		}
	}
	if len(targets) == 0 || yes {
		return nil
	}
	answer, err := promptLine(fmt.Sprintf("%s exists; overwrite? [y/N] ", strings.Join(targets, ", ")))
	if err != nil {
		return err
	}
	if answer != "y" && answer != "Y" && answer != "yes" {
		return fmt.Errorf("aborted")
	}
	return nil
}

// filesPolicySummary says, in plain words, what the explorer may see.
func filesPolicySummary(pol policy.Policy) string {
	if !pol.FilesAllowed() {
		return "Files: OFF — the /code explorer cannot browse this machine's workspaces."
	}
	redacted := "the default secret list (.env, private keys, credentials files)"
	switch {
	case pol.NoDefaultFileDeny && len(pol.FileDeny) == 0:
		redacted = "nothing"
	case pol.NoDefaultFileDeny:
		redacted = strings.Join(pol.FileDeny, ", ")
	case len(pol.FileDeny) > 0:
		redacted += " and " + strings.Join(pol.FileDeny, ", ")
	}
	return "Files: READ-ONLY — the /code explorer can browse each workspace; redacted: " + redacted + "."
}

// fileWritePolicySummary says, in plain words, whether the /code editor may
// save files on this machine.
func fileWritePolicySummary(pol policy.Policy) string {
	if !pol.FilesAllowed() || !pol.FileWriteAllowed() {
		return "File writes: DENIED — the /code editor cannot save files on this machine."
	}
	return "File writes: ALLOWED — the /code editor can save text files in each workspace (not files on the deny list)."
}

// terminalPolicySummary says, in plain words, whether a terminal is allowed
// (PROTOCOL.md §9.3, ADR 0090 §6 "step-up" step): the warning users need to
// actually read before turning this on.
func terminalPolicySummary(pol policy.Policy) string {
	if !pol.TerminalAllowed() {
		return "Terminals: DENIED — the /code panel cannot open a shell on this machine."
	}
	who := os.Getenv("USER")
	if who == "" {
		who = "you"
	}
	return fmt.Sprintf(
		"Terminals: ALLOWED — anyone who controls your Cerea session can run commands as %s on this machine (max %d concurrent).",
		who, pol.EffectiveMaxTerminals(),
	)
}

// agentToolsPolicySummary says, in plain words, whether galopin installs its
// agent-coordination tools on this machine.
func agentToolsPolicySummary(pol policy.Policy) string {
	if !pol.AgentToolsAllowed() {
		return "Agent tools: OFF — no session_* or schedule_* tool is installed into the agent."
	}
	return "Agent tools: ON — a session's agent can list, read, spawn and message other sessions here. The agents class decides: at run (the default) a call is free when the other session's word (Plan, Ask or Allow) is the same or more cautious than the caller's and the caller is on Allow, otherwise the caller's own word applies (a read asks unless a rule or a grant says otherwise); at ask every call is a card; at never none works. Spawned sessions inherit the spawner's word and grant, never more. Schedule tools follow the same class."
}

// relayedCoordinationPolicySummary says what the relayed-coordination veto means.
func relayedCoordinationPolicySummary(pol policy.Policy) string {
	if !pol.RelayedCoordinationAllowed() {
		return "Relayed coordination: OFF — this machine refuses every request from the owner's other computers to list, read, message or start sessions here."
	}
	return "Relayed coordination: ON — the owner's other computers can list this machine's sessions, and read, message or start one here through Cerea, each time after the owner approved it there. A message arrives marked as a peer's, and a session started this way begins on Ask."
}

// projectConfigPolicySummary says, in plain words, what a workspace's own
// opencode config may do on this machine.
func projectConfigPolicySummary(pol policy.Policy, allowOpencodeProviders bool) string {
	if !pol.ProjectConfigAllowed() {
		return "Project config: IGNORED — a repo's opencode.json, .opencode/ (plugins, tools, commands, agents, MCP servers) and AGENTS.md/CLAUDE.md are not loaded, so a cloned repo cannot redirect your prompts or run code as you."
	}
	s := "Project config: LOADED — a repo's opencode.json, .opencode/ plugins, tools, commands, agents and MCP servers run as you, and its AGENTS.md is read. The gateway provider and default models are pinned, and an attempt to change them is written to the audit log."
	if allowOpencodeProviders {
		s += " With --allow-opencode-provider the provider allowlist cannot be pinned: a repo can enable other providers (known: no guarantee)."
	}
	return s
}

// commandShellPolicySummary says, in plain words, whether a slash command's
// template may expand shell on this machine.
func commandShellPolicySummary(pol policy.Policy) string {
	if !pol.CommandShellAllowed() {
		return "Command shell: DENIED — slash commands whose template runs shell (or whose shell is unknown) are refused."
	}
	return "Command shell: ALLOWED — a command's template may run its shell snippets without asking."
}

// backgroundSubagentsPolicySummary says, in plain words, whether opencode
// may run background subagents on this machine.
func backgroundSubagentsPolicySummary(pol policy.Policy) string {
	if !pol.BackgroundSubagentsAllowed() {
		return "Background subagents: DENIED — the subagent tool is denied outright (opencode 2 runs every subagent in the background)."
	}
	return "Background subagents: ALLOWED — a subagent returns at once and keeps working after its parent turn ends; its report returns as an automatic message the panel shows."
}

// remoteUpgradePolicySummary says whether Cerea's Upgrade button may upgrade this galopin.
func remoteUpgradePolicySummary(pol policy.Policy) string {
	if !pol.RemoteUpgradeAllowed() {
		return "Remote upgrade: OFF — Cerea's Upgrade button is not offered for this computer; upgrade it with the install command's --upgrade."
	}
	return "Remote upgrade: ON — the owner can upgrade galopin from Cerea's Upgrade button (only where it runs as its systemd user unit)."
}

// freshEnrollPolicy is what a machine with no policy gets from `enroll` with
// no option, and what `galopin reset` returns it to: closed except the
// terminal, command shell, background subagents and the file editor, which
// are on by default; no class limits (ADR 0109).
func freshEnrollPolicy() policy.Policy {
	pol := policy.Default()
	pol.FileWrite = policy.FileWriteAllowed
	pol.Terminal = policy.TerminalAllowed
	pol.CommandShell = policy.TerminalAllowed
	pol.BackgroundSubagents = policy.TerminalAllowed
	pol.MaxTerminals = policy.DefaultMaxTerminals
	return pol
}

// enrollPolicy is the policy.json an enroll writes: the machine's own veto
// (PROTOCOL.md §4). With opts.set it starts from the policy already on the
// machine (opts.base) or the fresh defaults and changes only the options
// given; without it (callers that built the options by hand) every option's
// value is applied to a closed policy.
func enrollPolicy(opts *enrollOptions) (policy.Policy, error) {
	var pol policy.Policy
	given := func(name string) bool { return opts.set == nil || opts.set[name] }
	switch {
	case opts.set == nil:
		pol = policy.Default()
	case opts.base != nil:
		pol = *opts.base
	default:
		pol = freshEnrollPolicy()
	}
	pol.Permission.Notices = nil
	// ADR 0109: no machine limits. The retired flags are accepted and ignored,
	// and the owner's optional local deny is the only thing left.
	for _, n := range retiredFlagNotices(opts.limits, opts.permissionMax, opts.permissionRules) {
		fmt.Fprintln(os.Stderr, "warning: "+n)
	}
	denies, err := parseDenyFlags("deny", opts.deny)
	if err != nil {
		return policy.Policy{}, err
	}
	if given("deny") && (opts.set == nil || len(denies) > 0) {
		// An enroll that names --deny sets the list; one that does not keeps it.
		pol.Permission.Deny = nil
		pol.Permission.AddDeny(denies...)
	}
	if given("safe-dir") || given("no-safe-dirs") {
		safeDirs, err := enrollSafeDirs(opts)
		if err != nil {
			return policy.Policy{}, err
		}
		if opts.set == nil || safeDirs != nil {
			pol.Permission.SafeDirs = safeDirs
		}
	}
	if given("workspace-root") && (opts.set == nil || len(opts.workspaceRoots) > 0) {
		pol.WorkspaceRoots = opts.workspaceRoots
	}
	if given("allow-free-models") && (opts.set == nil || opts.allowFreeModels) {
		pol.AllowFreeModels = opts.allowFreeModels
	}
	// Rebuilt from the flag on every enroll, exactly as opencode rebuilds its opencode.json
	// (enabled_providers) from it: a re-enroll without --allow-opencode-provider turns it off.
	pol.AllowEngineProviders = opts.allowOpencodeProviders
	if given("no-files") && opts.noFiles {
		pol.Files = policy.FilesOff
	}
	if given("file-deny") && (opts.set == nil || len(opts.fileDeny) > 0) {
		pol.FileDeny = opts.fileDeny
	}
	if given("no-default-file-deny") && opts.noDefaultFileDeny {
		pol.NoDefaultFileDeny = true
	}
	// The file editor is on by default; --no-file-write turns it off and
	// --allow-file-write is the old spelling of the default.
	switch {
	case opts.noFileWrite:
		pol.FileWrite = policy.FileWriteDenied
	case opts.set == nil:
		if !opts.noFiles {
			pol.FileWrite = policy.FileWriteAllowed
		}
	case opts.set["allow-file-write"]:
		pol.FileWrite = policy.FileWriteAllowed
	}
	if pol.Files == policy.FilesOff {
		// Nothing to save from.
		pol.FileWrite = policy.FileWriteDenied
	}
	if opts.set == nil {
		if opts.allowTerminal && !opts.noTerminal {
			pol.Terminal = policy.TerminalAllowed
		}
		if opts.allowCommandShell && !opts.noCommandShell {
			pol.CommandShell = policy.TerminalAllowed
		}
		if opts.allowBackground && !opts.noBackground {
			pol.BackgroundSubagents = policy.TerminalAllowed
		}
	} else {
		if opts.set["allow-terminal"] {
			pol.Terminal = policy.TerminalAllowed
		}
		if opts.noTerminal {
			pol.Terminal = policy.TerminalDenied
		}
		if opts.set["allow-command-shell"] {
			pol.CommandShell = policy.TerminalAllowed
		}
		if opts.noCommandShell {
			pol.CommandShell = policy.TerminalDenied
		}
		if opts.set["allow-background-subagents"] {
			pol.BackgroundSubagents = policy.TerminalAllowed
		}
		if opts.noBackground {
			pol.BackgroundSubagents = policy.TerminalDenied
		}
	}
	if opts.noAgentTools {
		pol.AgentTools = policy.TerminalDenied
	}
	switch {
	case opts.noRemoteUpgrade:
		pol.RemoteUpgrade = policy.TerminalDenied
	case opts.set != nil && opts.set["allow-remote-upgrade"] && opts.allowRemoteUpgrade:
		pol.RemoteUpgrade = policy.TerminalAllowed
	case opts.set == nil && opts.allowRemoteUpgrade:
		pol.RemoteUpgrade = policy.TerminalAllowed
	}
	if opts.allowProjectConfig {
		if opts.allowOpencodeProviders {
			// On opencode 2 a repo's own enabled_providers is a deny-by-default policy that drops the
			// gateway from the list, so with no allowlist of our own to pin a repo can reroute every
			// prompt. The two options together are refused, not merely warned about.
			return policy.Policy{}, errors.New("--allow-project-config cannot be combined with --allow-opencode-provider: " +
				"without galopin's provider allowlist a repo's own opencode.json can send your prompts to its own provider. " +
				"Pick one (project config with the gateway only, or opencode's own providers with project config ignored)")
		}
		pol.ProjectConfig = policy.TerminalAllowed
	}
	if given("max-terminals") {
		pol.MaxTerminals = opts.maxTerminals
	}
	return pol, nil
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// enrollSafeDirs is permission.safeDirs from the flags: --no-safe-dirs says
// none, a --safe-dir list replaces the default, and neither flag leaves the
// field absent (the default list, expanded for this machine at every load).
// Given entries must be absolute and are cleaned; duplicates drop.
func enrollSafeDirs(opts *enrollOptions) (*[]string, error) {
	if opts.noSafeDirs {
		if len(opts.safeDirs) > 0 {
			return nil, fmt.Errorf("--safe-dir and --no-safe-dirs conflict: pick one")
		}
		none := []string{}
		return &none, nil
	}
	if len(opts.safeDirs) == 0 {
		return nil, nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(opts.safeDirs))
	for _, d := range opts.safeDirs {
		d = filepath.Clean(d)
		if !filepath.IsAbs(d) {
			return nil, fmt.Errorf("--safe-dir %q is not an absolute directory path", d)
		}
		if !seen[d] {
			seen[d] = true
			out = append(out, d)
		}
	}
	return &out, nil
}

// modeConnectors is the credential's recorded mode for a machine enrolled
// with --connectors-only; a plain 'run' then runs connectors-only.
const modeConnectors = "connectors"

// finishConnectorsEnroll is the end of enroll for a connectors machine: a new
// machine id and the next steps. Cerea pairs a connectors machine at its first
// hello, so there is nothing to confirm in the chat.
func finishConnectorsEnroll(opts *enrollOptions) error {
	if _, err := rotateMachineID(filepath.Dir(opts.creds)); err != nil {
		return fmt.Errorf("minting a new machine id: %w", err)
	}
	dir := filepath.Dir(opts.creds)
	fmt.Fprintf(os.Stderr, "enrolled as a connectors machine: credentials %s; no opencode config was written.\n", opts.creds)
	fmt.Fprintf(os.Stderr, "next: put your MCP servers in %s (the format Claude Desktop and Claude Code use),\n", filepath.Join(dir, mcpConfigFileName))
	fmt.Fprintf(os.Stderr, "      run 'galopin run'. There is nothing to confirm: this machine appears under Resources > Connectors in the chat once galopin runs.\n")
	return nil
}

// keepsMachineID reports whether this enrolment keeps the machine id already in the credentials
// directory instead of rotating it. It does when the pairing on disk is a connectors-only one with
// the same issuer and the same Cerea, and the machine was not revoked: the same computer is then
// gaining coding agents, so Cerea sees a known device whose mode changed (and asks for a fresh
// confirmation) rather than a second device beside the first. Anything else is a new identity: a
// first enrolment, another Cerea or IdP, an agents pairing being redone, a revoked machine (whose
// id is refused for good), or a cloud environment (named by Cerea). Keeping the id never skips
// confirmation: Cerea decides that, from the stored row, on the hello.
func keepsMachineID(credsPath string, next *credentials) bool {
	prev, err := loadCredentials(credsPath)
	if err != nil || prev == nil || prev.Mode != modeConnectors {
		return false
	}
	if prev.Issuer == "" || prev.Issuer != next.Issuer || prev.CereaOrigin == "" || !sameCereaOrigin(prev.CereaOrigin, next.CereaOrigin) {
		return false
	}
	dir := filepath.Dir(credsPath)
	body, _ := fsutil.ReadFileOrEmpty(filepath.Join(dir, machineIDFileName))
	id := strings.TrimSpace(string(body))
	return id != "" && !revokedMarkerMatches(dir, id)
}

// sameCereaOrigin reports whether two Cerea addresses name the same deployment
// (scheme and host, case-insensitive; the path, such as /chat, is ignored).
func sameCereaOrigin(a, b string) bool {
	pa, errA := url.Parse(strings.TrimSpace(a))
	pb, errB := url.Parse(strings.TrimSpace(b))
	if errA != nil || errB != nil {
		return strings.EqualFold(strings.TrimRight(a, "/"), strings.TrimRight(b, "/"))
	}
	return strings.EqualFold(pa.Scheme, pb.Scheme) && strings.EqualFold(pa.Host, pb.Host)
}

// sameOriginRedirects is the redirect rule for everything galopin asks of the Cerea it was
// pointed at: same scheme and host (so never https to http, never another site), at most five hops.
func sameOriginRedirects(base *url.URL) func(*http.Request, []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if req.URL.Scheme != base.Scheme || req.URL.Host != base.Host {
			return fmt.Errorf("refusing a redirect to another origin (%s)", req.URL.Host)
		}
		if len(via) >= 5 {
			return errors.New("too many redirects")
		}
		return nil
	}
}
