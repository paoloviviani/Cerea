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
                [--engine auto|opencode|goose|vibe] [--group-choice-cmd ARG ...] [--yes]

  --engine     The coding agent this computer is paired with: opencode
               (default), goose, vibe (Mistral Vibe), or auto: the first
               installed of opencode, Mistral Vibe and goose, else opencode.
               'run' offers every agent it finds; new sessions start on this
               one until the user picks another. goose and vibe need the
               pinned release, which the install line fetches ('install.sh |
               sh -s -- --engine vibe'), or your own install; enroll writes
               galopin's own config for them (never ~/.vibe or
               ~/.config/goose).
               Recorded in the credential file, used by 'run', and kept when
               you re-enroll without the flag. With goose, enroll writes
               galopin's own goose config (never ~/.config/goose) instead of
               opencode.json; --allow-opencode-provider (which also applies to
               vibe, below) is opencode's and does nothing.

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
               (a Cerea under /chat is found without typing /chat)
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
               operators who want the built-ins too. Their models, opencode's
               own free models among them, are then listed and accepted
               (default: only pystino/* models, so spend always lands in the
               account this machine enrolled under).
               With --engine vibe it keeps Vibe's own built-in provider
               (Mistral, with its two default models) next to the gateway's.
               Sign in with 'galopin launch vibe -- --setup' or in Vibe itself.
               The sign-in is kept in the system keyring or, on a Linux
               computer without one, in ~/.vibe (mode 600). It is never in the
               environment of the commands the agent runs, and galopin never
               passes on MISTRAL_API_KEY, but such a command can still read
               those files or ask an unlocked keyring (Bash asks first by
               default). After signing in, restart 'galopin run': Vibe keeps a
               missing, rotated or signed-out key until then.
               Once you are signed in those models are listed and accepted
               with no other option. Usage
               is billed to your own Mistral account, not tracked by this
               deployment; personal use under Mistral's terms: do not share
               the account. Like opencode's, the flag is read on every enroll:
               a re-enroll without it turns this off. With it, Vibe's web
               search is on for every model and spends on your Mistral account;
               a search follows the "Fetch or search the web" rule (it asks,
               or runs on Allow or Auto).
   --no-remote-upgrade  Do not let Cerea's Upgrade button upgrade galopin on this
                computer (default: allowed, where galopin runs as its systemd
                user unit). The curl command still upgrades it by hand.
                --allow-remote-upgrade turns it back on in a re-enroll.
  --allow-auto-accept  Does nothing, and is accepted for one more release so
               existing scripts keep working. Auto-accept is gone: a session
               now has a Plan / Ask / Allow selector in the /code composer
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
               opencode.json written here; a session's Plan / Ask / Allow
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
  Files        You can always browse and edit this computer's workspaces from
               Cerea. Private keys and credentials files never go to a model
               by themselves: not through a shared folder, a slash command's
               @file, or a file the agent sends to be read or transcribed.
  --file-deny GLOB  Hide files matching GLOB everywhere, from you too
               (repeatable; a name like "*.secret", or a path tail like
               "config/prod.yml").
  Pairing      Every pairing of a coding-agent computer turns on: terminals
               (at most 8), shell in slash commands, galopin's agent tools and
               background subagents. A project's own opencode setup (its
               opencode.json, .opencode/ and AGENTS.md) is always loaded, and
               runs as you. To turn something off on this computer afterwards,
               use 'galopin policy set'. The options that used to turn one of
               these off at pairing are refused.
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
a new device (a coding-agent machine waits for your Confirm in the chat unless
it was enrolled with a pairing code; a connectors-only one is paired by itself). To pick up models added to the gateway, do NOT
re-enroll: run 'galopin models refresh'.

Environment:
  GALOPIN_PAIR_CODE  The one-time code from the command under "Pair a computer".
               A coding-agent computer enrolled with it needs no confirmation if
               galopin starts within 10 minutes of copying the command.
               It is kept beside the credentials until 'run' has sent it. It is
               not an option, because other users of this computer can read
               command lines.

On a Mac where the Cerea app is paired and galopin's own folder is not, enroll
without --creds adds coding agents to the app's entry for this Mac.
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
	fileDeny               []string
	noDefaultFileDeny      bool
	workspaceRoots         []string
	allowTerminal          bool
	allowCommandShell      bool
	noAgentTools           bool
	noVibeSearch           bool
	allowProjectConfig     bool
	allowBackground        bool
	noTerminal             bool
	noCommandShell         bool
	noBackground           bool
	noRemoteUpgrade        bool
	allowRemoteUpgrade     bool
	maxTerminals           int
	yes                    bool
	// appPairing: creds is the Cerea Mac app's pairing, chosen because no
	// --creds was given (app_pairing.go).
	appPairing bool
	// appMachineID is that pairing's machine id when enroll began.
	appMachineID string
	// pairCode is GALOPIN_PAIR_CODE, taken out of the environment (pair_code.go).
	pairCode string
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
	// Retired: still parsed so that an old pasted command enrolls, and ignored.
	fs.Bool("allow-free-models", false, "")
	fs.Var(stringListFlag{&opts.fileDeny}, "file-deny", "")
	fs.BoolVar(&opts.noDefaultFileDeny, "no-default-file-deny", false, "")
	// Retired: the computer's user can always browse and edit its workspaces.
	// Accepted so that an older pasted command enrolls, and ignored.
	for _, name := range retiredFileFlags {
		fs.Bool(name, false, "")
	}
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
	fs.BoolVar(&opts.noVibeSearch, "no-vibe-search", false, "")
	fs.BoolVar(&opts.allowProjectConfig, "allow-project-config", false, "")
	fs.BoolVar(&opts.allowBackground, "allow-background-subagents", true, "")
	fs.IntVar(&opts.maxTerminals, "max-terminals", policy.DefaultMaxTerminals, "")
	fs.BoolVar(&opts.yes, "yes", false, "")
	return fs, noDiscover
}

func runEnroll(args []string) error {
	// First, before anything can start a child process.
	opts := enrollOptions{pairCode: takePairCode()}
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
	if opts.engine == engineAuto {
		opts.engine = engineOpencode
		if !opts.connectorsOnly {
			opts.engine = installedEngine()
			fmt.Fprintf(os.Stderr, "note: --engine auto: pairing with %s\n", agentName(opts.engine))
		}
	}
	if !validEngine(opts.engine) {
		if _, rejected := engineRejected[opts.engine]; rejected {
			return fmt.Errorf("--engine %q: %v", opts.engine, engineRefusal(opts.engine))
		}
		return fmt.Errorf("--engine %q: want %q, %q, %q or %q", opts.engine, engineAuto, engineOpencode, engineGoose, engineVibe)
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
	// Refused before anything is done: ignoring one of these would open what its author
	// wanted closed.
	if err := refusedEnrollFlags(&opts); err != nil {
		return err
	}
	for _, n := range ignoredEnrollFlags(set, opts.connectorsOnly) {
		fmt.Fprintln(os.Stderr, "note: "+n)
	}
	// Here and not in enrollPolicy, which runs twice.
	if set["allow-free-models"] {
		fmt.Fprintln(os.Stderr, "note: --allow-free-models was removed and does nothing"+keepOwnProvidersHint(opts.engine))
	}
	if n := retiredFileFlagNotice(set); n != "" {
		fmt.Fprintln(os.Stderr, "warning: "+n)
	}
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
		if !opts.connectorsOnly {
			app, err := appPairingForEnroll(path, opts.cerea)
			if err != nil {
				return err
			}
			if app != "" {
				opts.creds = app
				fmt.Fprintf(os.Stderr, "Adding coding agents to the Cerea app's entry for this Mac, so the Mac stays one entry. (For a separate entry, pass --creds %q.)\n", path)
			}
		}
	}
	if path, ok := appPairingPath(opts.creds); ok && !opts.connectorsOnly && !(set["creds"] && appRunsThisEnroll()) {
		opts.creds, opts.appPairing = path, true
		app, err := checkAppPairing(opts.creds, opts.issuer)
		if err != nil {
			return err
		}
		if opts.cerea != "" && !sameCereaOrigin(opts.cerea, app.CereaOrigin) {
			return fmt.Errorf("the Cerea app's pairing is for %s, not %s", app.CereaOrigin, opts.cerea)
		}
		// The address the app connects to, path included.
		opts.cerea = app.CereaOrigin
	}
	if set["group"] && set["default-group"] {
		return fmt.Errorf("--group and --default-group conflict: pin one group, or follow your Pystino default")
	}
	// Pairing again under a running agent would swap its credential out from
	// under it (and leave two galopins refreshing different tokens).
	unlockInstance, err := lockInstanceFor(opts.creds, "enroll", 0)
	if err != nil {
		if !opts.appPairing {
			return fmt.Errorf("%w -- enroll replaces its credential, so stop the agent first, then enroll again", err)
		}
		if unlockInstance, err = stopAppGalopin(opts.creds, err, opts.yes); err != nil {
			return err
		}
	}
	defer unlockInstance()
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
	if opts.cerea == "" {
		return nil
	}
	base, err := url.Parse(strings.TrimSuffix(opts.cerea, "/"))
	// An address typed without a path is checked even when nothing else is missing: it is recorded,
	// and 'run' dials it.
	noPath := err == nil && base.Path == ""
	missing := needIssuer || needGateway || needClient || needFlow
	if !missing && !(noPath && set["cerea"]) {
		return nil
	}
	if err != nil || base.Host == "" || !secureURL(base) {
		fmt.Fprintf(os.Stderr, "note: not asking %s for its sign-in settings (it needs an https address); you will be asked for what is missing.\n", opts.cerea)
		return nil
	}
	c := *client
	c.CheckRedirect = sameOriginRedirects(base)
	facts, found, err := askCereaFacts(&c, base)
	if noPath && (found == nil || facts.Issuer == "") {
		// The person may have left out the path Cerea lives under: /chat, as the deploy kit has it.
		chat := *base
		chat.Path = "/chat"
		if f, at, chatErr := askCereaFacts(&c, &chat); chatErr == nil && at != nil && f.Issuer != "" {
			facts, found, err = f, at, nil
		}
	}
	if !missing && (err != nil || found == nil || facts.Issuer == "") {
		fmt.Fprintf(os.Stderr, "note: no Cerea answered at %s or %s/chat; keeping the address as typed.\n", base, base)
		return nil
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "note: could not ask %s for its sign-in settings (%v); you will be asked for what is missing.\n", base, err)
		return nil
	}
	if found == nil {
		return nil
	}
	if noPath && facts.Issuer != "" && found.Path != "" {
		base = found
		opts.cerea = base.String()
		fmt.Fprintf(os.Stderr, "Cerea answers at %s: using that address.\n", opts.cerea)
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

// askCereaFacts reads the enroll.json of the Cerea at base, and says at which address it answered:
// base, or where a redirect on the same site led. That address is nil when no Cerea answered.
func askCereaFacts(c *http.Client, base *url.URL) (facts cereaEnrollFacts, at *url.URL, err error) {
	const page = "/galopin/enroll.json"
	resp, err := c.Get(base.String() + page)
	if err != nil {
		return facts, nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return facts, nil, nil
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&facts) != nil {
		return cereaEnrollFacts{}, nil, nil
	}
	found := *base
	if path, ok := strings.CutSuffix(resp.Request.URL.Path, page); ok {
		found.Path = path
	}
	return facts, &found, nil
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
	account := ""
	if opts.appPairing {
		next := &credentials{Issuer: issuer, CereaOrigin: strings.TrimSuffix(opts.cerea, "/")}
		if opts.appMachineID, err = appMachineID(opts.creds, next); err != nil {
			return err
		}
		account, err = appAccount(ctx, opts.creds, doc)
		if errors.Is(err, errAppSignInEnded) {
			return fmt.Errorf("%w: renew it with 'galopin auth login --creds %q', then enroll again", err, opts.creds)
		}
		if err != nil {
			return err
		}
	}
	tokens, err := signIn(ctx, doc, opts.clientID, useDevice, defaultDeviceHooks())
	if err != nil {
		return err
	}
	if opts.appPairing {
		if err := checkSameAccount(ctx, doc, account, tokens); err != nil {
			return err
		}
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

	replaced := opts.creds
	if opts.appPairing {
		replaced = "" // adding to it is what enroll said it does
	}
	if err := confirmOverwrite(opts.output, replaced, opts.yes); err != nil {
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
	// goose has no built-in providers to keep.
	if goose {
		pol.AllowEngineProviders = nil
	}
	// Before anything here is written: a code an earlier enrolment left does not belong to the new
	// credentials, also when this enrolment fails part way. This one's is kept last.
	savePairCode(opts.creds, "")
	// Read before the file is overwritten: adding coding agents to a connectors-only pairing keeps
	// the machine id (see keepsMachineID).
	keepID := !connectors && opts.cloud == nil && keepsMachineID(opts.creds, creds)
	if opts.appPairing {
		// The app reads the credentials to know that this Mac runs coding agents, so
		// they are written last (below): a failure before that leaves its pairing as it was.
		if id, err := appMachineID(opts.creds, creds); err != nil {
			return err
		} else if id != opts.appMachineID {
			return errors.New("this Mac was connected again in the Cerea app meanwhile, so nothing was changed: enroll again")
		}
	} else if err := saveCredentials(opts.creds, creds); err != nil {
		return err
	}
	if connectors {
		return finishConnectorsEnroll(opts)
	}
	var vibeLogin vibeSignIn
	var vibeOwn vibeOwnList
	if goose {
		if err := writeGooseEngineConfig(gooseRootFor(opts.creds), creds, models); err != nil {
			return err
		}
	} else if vibe {
		if pol.OwnProviders() {
			vibeLogin = sessionVibeSignIn(vibeHomeFor(opts.creds))
			vibeOwn = sessionVibeOwnModels(vibeHomeFor(opts.creds), vibeLogin)
		}
		if err := writeVibeEngineConfigWith(vibeHomeFor(opts.creds), creds, models, vibeOwn, pol.VibeSearchAllowed()); err != nil {
			return err
		}
	} else {
		ocConfig := buildOpencodeConfig(shimAddr, shimSecret, models, opts.allowOpencodeProviders, false)
		ocConfig.Permission = staticPermission()
		if err := writeOpencodeConfig(opts.output, ocConfig); err != nil {
			return err
		}
	}

	if pol.Terminal == policy.TerminalAllowed {
		fmt.Fprintln(os.Stderr, "warning: terminals are on: the /code panel can open a remote shell here, outside every permission rule ('galopin policy set --no-terminal' turns them off).")
	}
	savePolicy := policy.Save
	if opts.appPairing {
		// The app may bring a newer galopin than this one.
		savePolicy = policy.SaveKeepingUnknown
	}
	if err := savePolicy(policyPathFor(opts.creds), pol); err != nil {
		return err
	}
	if opts.appPairing {
		if err := saveCredentials(opts.creds, creds); err != nil {
			return err
		}
	}
	fmt.Fprintln(os.Stderr, filesPolicySummary(pol))
	fmt.Fprintln(os.Stderr, terminalPolicySummary(pol))
	fmt.Fprintln(os.Stderr, commandShellPolicySummary(pol))
	fmt.Fprintln(os.Stderr, agentToolsPolicySummary(pol))
	if !connectors {
		applyProjectRules(&pol, opts.engine)
	}
	printLine(os.Stderr, projectConfigPolicySummary(pol, opts.engine))
	fmt.Fprintln(os.Stderr, backgroundSubagentsPolicySummary(pol))
	fmt.Fprintln(os.Stderr, remoteUpgradePolicySummary(pol))
	fmt.Fprintln(os.Stderr, permissionPolicySummary(pol))
	if opts.base != nil {
		fmt.Fprintln(os.Stderr, "note: re-enrolled: the settings already on this machine were kept except the options you passed ('galopin reset' returns the policy to the defaults).")
	}
	if opts.base != nil && !connectors {
		for _, line := range turnedOnByPairing(*opts.base, pol, opts.engine) {
			fmt.Fprintln(os.Stderr, "note: "+line)
		}
	}
	if opts.base != nil && opts.base.OutsideModelsAllowed() && !pol.OutsideModelsAllowed() {
		fmt.Fprintln(os.Stderr, "note: models outside the gateway were allowed on this machine and no longer are"+keepOwnProvidersHint(opts.engine))
	}
	// opencode loads the user's own global config into every session, so a
	// model pinned there outside Pystino would bypass this gateway (or break
	// background results once the provider is unreachable). Warn now, while
	// the files can still be fixed; run reports them again at every start.
	if !goose && !vibe {
		for _, p := range scanModelPins(pol) {
			fmt.Fprintf(os.Stderr, "warning: %s\n", p.Warning())
		}
	}
	if opts.allowAutoAccept {
		fmt.Fprintln(os.Stderr, "warning: --allow-auto-accept does nothing any more: auto-accept was replaced by the Plan / Ask / Allow selector in the /code composer. Nothing was written for it; drop the flag.")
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
		asks := ", and asks you to confirm it under Computers."
		if opts.pairCode != "" {
			asks = "."
		}
		fmt.Fprintln(os.Stderr, "note: this computer keeps its machine id: Cerea sees the same computer, now with coding agents"+asks)
	} else if _, err := rotateMachineID(filepath.Dir(opts.creds)); err != nil {
		return fmt.Errorf("minting a new machine id: %w", err)
	}

	if goose {
		fmt.Fprintf(os.Stderr, "wrote galopin's goose config under %s (provider galopin via local proxy %s; never ~/.config/goose) and credentials %s\n", gooseRootFor(opts.creds), shimAddr, opts.creds)
		fmt.Fprintln(os.Stderr, engineNote(engineGoose, packaging.GooseVersion(), gooseInstalledNote))
		fmt.Fprintf(os.Stderr, "'galopin goose setup' also points your own goose (Desktop, CLI, editor extension) at the same proxy.\n")
	} else if vibe {
		fmt.Fprintf(os.Stderr, "wrote galopin's Mistral Vibe config under %s (provider galopin via local proxy %s; never ~/.vibe) and credentials %s\n", vibeHomeFor(opts.creds), shimAddr, opts.creds)
		fmt.Fprintln(os.Stderr, engineNote(engineVibe, packaging.VibeVersion(), vibeInstalledNote))
		if pol.OwnProviders() {
			search := "Vibe's web search is on. A search follows the \"Fetch or search the web\" rule: it asks, or runs on Allow or Auto ('galopin policy set --no-vibe-search' turns it off)."
			if pol.NoVibeSearch {
				search = "Vibe's web search is off on this computer."
			}
			fmt.Fprintln(os.Stderr, search)
			fmt.Fprintln(os.Stderr, "Vibe's own providers: kept. Vibe's built-in Mistral models are listed next to the gateway's once you have signed in to Mistral; usage is billed to your own Mistral account, not to this deployment (personal use under Mistral's terms: do not share the account).")
			if vibeLogin.ok {
				fmt.Fprintf(os.Stderr, "Mistral sign-in: found in %s.\n", vibeLogin.where())
			} else {
				fmt.Fprintf(os.Stderr, "%s.\n", vibeLogin.missing())
			}
			for _, n := range vibeOwn.notes() {
				fmt.Fprintf(os.Stderr, "%s.\n", n)
			}
		}
	} else {
		fmt.Fprintf(os.Stderr, "wrote opencode config %s (provider pystino via local proxy %s) and credentials %s\n", opts.output, shimAddr, opts.creds)
		if !opts.appPairing {
			fmt.Fprintf(os.Stderr, "'galopin run' finds the opencode config through the credentials, from any directory.\n")
		}
	}
	fmt.Fprintf(os.Stderr, "%s\n", billingStartupLine(creds))
	// Last, so that a failed enrolment leaves no code.
	paired := savePairCode(opts.creds, opts.pairCode)
	if opts.appPairing && paired {
		fmt.Fprintf(os.Stderr, "next: open the Cerea app, which runs galopin (press Start or Try Again there if this Mac stays offline). %s If you had turned its coding agents off, turn them on there.\n", pairCodeNote)
	} else if paired {
		fmt.Fprintf(os.Stderr, "next: run 'galopin run'. %s\n", pairCodeNote)
		fmt.Fprintf(os.Stderr, "      (for opencode on its own without the panel, 'galopin serve' runs just the local gateway proxy.)\n")
	} else if opts.appPairing {
		fmt.Fprintf(os.Stderr, "next: open the Cerea app, which runs galopin (press Start or Try Again there if this Mac stays offline), then confirm this computer in Cerea under Computers, or turn its coding agents on there if you had turned them off.\n")
	} else {
		fmt.Fprintf(os.Stderr, "next: run 'galopin run', then confirm this machine in the chat's /code panel.\n")
		fmt.Fprintf(os.Stderr, "      (for opencode on its own without the panel, 'galopin serve' runs just the local gateway proxy.)\n")
	}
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

// filesPolicySummary says, in plain words, that the workspaces can be browsed
// and edited from Cerea, and what stays hidden.
func filesPolicySummary(pol policy.Policy) string {
	hidden := "nothing"
	if len(pol.FileDeny) > 0 {
		hidden = strings.Join(pol.FileDeny, ", ")
	}
	return "Files: you can browse and edit this computer's workspaces from Cerea; hidden from you too: " + hidden +
		". Private keys and credentials files never go to a model by themselves."
}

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
	return "Relayed coordination: ON — the owner's other computers can list this machine's sessions, and read, message or start one here through Cerea, after the owner approved it there or the permissions they set allowed it. A message arrives marked as a peer's, and a session started this way begins on Ask."
}

// printLine writes a summary line that may not apply.
func printLine(w io.Writer, line string) {
	if line != "" {
		fmt.Fprintln(w, line)
	}
}

// projectConfigPolicySummary says, in plain words, what a workspace's own
// opencode config may do on this machine. goose and Vibe have no such line.
func projectConfigPolicySummary(pol policy.Policy, engine string) string {
	if engine == engineGoose || engine == engineVibe {
		return ""
	}
	if !pol.ProjectConfigAllowed() {
		return "Project config: IGNORED — a repo's opencode.json, .opencode/ and AGENTS.md/CLAUDE.md are not loaded on this computer."
	}
	s := "Project config: LOADED — a repo's opencode.json, .opencode/ plugins, tools, commands, agents and MCP servers run as you, and its AGENTS.md is read."
	if pol.OwnProviders() {
		return s + " This computer keeps the engine's own providers, so a repo can send your prompts to another server."
	}
	return s + " The gateway provider and default models are pinned, and an attempt to change them is written to the audit log."
}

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

// keepOwnProvidersHint ends a note with the option that keeps the engine's own
// models, for the engines that have some.
func keepOwnProvidersHint(engine string) string {
	switch engine {
	case engineGoose:
		return "."
	case engineVibe:
		return "; --allow-opencode-provider keeps Vibe's own providers."
	}
	return "; --allow-opencode-provider keeps opencode's own models, its free ones included."
}

// freshEnrollPolicy is what a machine with no policy gets from `enroll` with
// no option, and what `galopin reset` returns it to: closed except the
// terminal, command shell and background subagents, which
// are on by default; no class limits (ADR 0109).
func freshEnrollPolicy() policy.Policy {
	pol := policy.Default()
	pol.Terminal = policy.TerminalAllowed
	pol.CommandShell = policy.TerminalAllowed
	pol.BackgroundSubagents = policy.TerminalAllowed
	pol.MaxTerminals = policy.DefaultMaxTerminals
	pol.PairingRules = policy.CurrentPairingRules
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
	// The option is gone. A computer paired with it keeps it until it is enrolled again.
	pol.AllowFreeModels = false
	// Rebuilt from the flag on every enroll, exactly as opencode rebuilds its opencode.json
	// (enabled_providers) from it: a re-enroll without --allow-opencode-provider turns it off.
	kept := opts.allowOpencodeProviders
	pol.AllowEngineProviders = &kept
	if given("file-deny") && (opts.set == nil || len(opts.fileDeny) > 0) {
		pol.FileDeny = opts.fileDeny
	}
	switch {
	case opts.noRemoteUpgrade:
		pol.RemoteUpgrade = policy.TerminalDenied
	case opts.set != nil && opts.set["allow-remote-upgrade"] && opts.allowRemoteUpgrade:
		pol.RemoteUpgrade = policy.TerminalAllowed
	case opts.set == nil && opts.allowRemoteUpgrade:
		pol.RemoteUpgrade = policy.TerminalAllowed
	case opts.base != nil && !opts.base.RemoteUpgradeAllowed():
		// Off only because the terminal and the command shell were: it stays off when
		// pairing turns those back on.
		pol.RemoteUpgrade = policy.TerminalDenied
	}
	if !opts.connectorsOnly {
		// ADR 0180: every pairing of a coding-agent computer gives these.
		pol.Terminal = policy.TerminalAllowed
		pol.MaxTerminals = policy.DefaultMaxTerminals
		pol.CommandShell = policy.TerminalAllowed
		pol.AgentTools = policy.TerminalAllowed
		pol.BackgroundSubagents = policy.TerminalAllowed
		pol.NoVibeSearch = false
		pol.PairingRules = policy.CurrentPairingRules
		pol.ProjectConfigOff = false
	}
	return pol, nil
}

// turnedOnByPairing says, a line each, what a pairing turned on that was off on this
// computer before.
func turnedOnByPairing(base, pol policy.Policy, engine string) []string {
	var out []string
	if !base.TerminalAllowed() && pol.TerminalAllowed() {
		out = append(out, fmt.Sprintf("terminals were off on this computer and are now on (at most %d).", pol.EffectiveMaxTerminals()))
	} else if was, now := base.EffectiveMaxTerminals(), pol.EffectiveMaxTerminals(); was != now {
		out = append(out, fmt.Sprintf("the number of terminals open at once was %d and is now %d.", was, now))
	}
	if !base.CommandShellAllowed() && pol.CommandShellAllowed() {
		out = append(out, "shell in slash commands was off on this computer and is now on.")
	}
	if !base.AgentToolsAllowed() && pol.AgentToolsAllowed() {
		line := "agent tools were off on this computer and are now on."
		if pol.RelayedCoordinationAllowed() {
			line = "agent tools were off on this computer and are now on, with requests from your other computers."
		}
		out = append(out, line)
	}
	if !base.BackgroundSubagentsAllowed() && pol.BackgroundSubagentsAllowed() {
		out = append(out, "background subagents were off on this computer and are now on.")
	}
	if base.NoVibeSearch && pol.VibeSearchAllowed() && engine == engineVibe {
		out = append(out, "Vibe's web search was off on this computer and is now on (it follows the web rule).")
	}
	if (engine == "" || engine == engineOpencode) && base.ProjectConfigOff && pol.ProjectConfigAllowed() {
		out = append(out, "a project's own opencode setup was not loaded on this computer and now is, beside opencode's own providers.")
	}
	return out
}

// refusedEnrollFlags refuses the options that turned something off at pairing: pairing
// turns it on now, so ignoring one would open what its author wanted closed.
func refusedEnrollFlags(opts *enrollOptions) error {
	given := func(name string) bool { return opts.set[name] }
	off := func(flagName, set string) error {
		msg := fmt.Sprintf("%s is no longer an option of enroll: pairing always turns this on.", flagName)
		if set != "" {
			msg += fmt.Sprintf(" Nothing was done. Run the command without it, then turn it off on this computer with 'galopin policy set %s'.", set)
		} else {
			msg += " Nothing was done. Run the command without it; there is no way to turn it off."
		}
		return errors.New(msg)
	}
	// A connectors-only pairing turns none of these on, so there is nothing to open.
	if opts.connectorsOnly {
		return nil
	}
	switch {
	case opts.noTerminal || (given("allow-terminal") && !opts.allowTerminal):
		return off("--no-terminal", "--no-terminal")
	case opts.noCommandShell || (given("allow-command-shell") && !opts.allowCommandShell):
		return off("--no-command-shell", "--no-command-shell")
	case opts.noAgentTools:
		return off("--no-agent-tools", "--no-agent-tools")
	case opts.noBackground || (given("allow-background-subagents") && !opts.allowBackground):
		return off("--no-background-subagents", "--no-background-subagents")
	case opts.noVibeSearch:
		return off("--no-vibe-search", "--no-vibe-search")
	case given("allow-project-config") && !opts.allowProjectConfig:
		return off("--allow-project-config=false", "")
	case given("max-terminals") && opts.maxTerminals < policy.DefaultMaxTerminals:
		set := "--no-terminal"
		if opts.maxTerminals > 0 {
			set = fmt.Sprintf("--max-terminals %d", opts.maxTerminals)
		}
		return off(fmt.Sprintf("--max-terminals %d", opts.maxTerminals), set)
	}
	return nil
}

// ignoredEnrollFlags is one note per option that only restated a default or opened
// something, and now does nothing. Call it after refusedEnrollFlags.
func ignoredEnrollFlags(set map[string]bool, connectorsOnly bool) []string {
	var out []string
	for _, name := range []string{
		"allow-terminal", "allow-command-shell", "allow-background-subagents", "allow-project-config",
		"no-default-file-deny", "max-terminals", "no-terminal", "no-command-shell", "no-agent-tools",
		"no-background-subagents", "no-vibe-search",
	} {
		if !set[name] {
			continue
		}
		why := "pairing sets this by itself."
		if connectorsOnly {
			why = "a connectors-only pairing turns none of these on."
		}
		if name == "no-default-file-deny" {
			why = "secret files are no longer hidden from you, and never go to a model by themselves."
		}
		out = append(out, fmt.Sprintf("--%s does nothing any more: %s", name, why))
	}
	return out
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
	fmt.Fprintf(os.Stderr, "      run 'galopin run'. There is nothing to confirm: this machine appears under Resources > Local connectors in the chat once galopin runs.\n")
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
