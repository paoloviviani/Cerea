// Command galopin authenticates a human to the Pystino gateway through
// the bundled IdP (ADR 0084), wires up opencode, and (via `run`) supervises
// opencode and a WSS link to Cerea that drives coding sessions through this
// machine. See PROTOCOL.md for the wire protocol `run` speaks to Cerea.
//
// An OIDC access token expires in minutes (ADR 0040 contrasts API keys as
// "not expiring in five minutes"), while opencode holds a static apiKey. So
// `enroll` authenticates once and records how to renew, and `serve` is the
// local shim that owns the renewal so opencode never sees it. `run` grows
// out of `serve`: it starts the shim, supervises `opencode serve`, and dials
// out to Cerea.
package main

import (
	_ "embed"
	"errors"
	"flag"
	"fmt"
	"os"
)

//go:embed THIRD_PARTY_LICENSES
var thirdPartyLicenses string

const usage = `galopin — authenticate to the Pystino gateway and run opencode for Cerea.

Usage:
  galopin <command> [options]

Commands:
  enroll    Run the OAuth flow, pick a billing group, write opencode.json
            and store the refresh credential.
  cloud-enroll  Enroll a hosted (cloud) environment with the one-time code Cerea
            minted for it, with no sign-in (ADR 0130; used by the galopin-hosted image).
  auth      Sign in again without re-enrolling ('auth login', alias 'auth
            refresh') or show the credential's state ('auth status').
  serve     Local refreshing proxy shim: opencode points its baseURL here,
            the shim injects a fresh access token plus x-bill-to per request.
  run       Supervise opencode and dial out to Cerea over WSS (PROTOCOL.md).
  engine    Install the pinned goose or Mistral Vibe beside galopin
            ('engine install goose|vibe').
  launch    Start your own interactive opencode, goose, vibe or claude
            ('launch TOOL') set up as galopin sets it up, without dialing Cerea.
  setup     Add a short command for 'launch' ('setup claude' adds
            'claude-galopin') or wire a desktop app ('setup goose --desktop').
  status    Say how galopin is kept running here (service, terminal,
            container) and how to stop or remove it.
  models    Re-discover the gateway's models ('models refresh') without
            re-enrolling.
  goose     Point your own goose (Desktop, CLI, editor extension) at galopin's
            proxy ('goose setup').
  connectors  List, test and sign in to the MCP servers this machine offers
            to the chat ('connectors list|test|login').
  files     Choose the folders this computer shares with the chat through the
            built-in cerea-files connector ('files list|add|remove|set').
  browser   Offer the Cerea desktop app's browser to the chat ('browser
            setup|enable|disable|status').
  policy    Show, or locally tighten, this machine's policy.json.
  reset     Return this machine's policy to the defaults (keeps credentials
            and the pairing with Cerea).
  service   Keep 'galopin run' going: start at login, restart if it stops
            ('service install|restart|uninstall|status').
  version   Print galopin's version.
  upgrade   Upgrade this galopin (and its engine) from the Cerea it is enrolled
            with, keeping enrollment and settings.
  licenses  Print the third-party licence notices compiled into this binary.

Run 'galopin <command> -h' for that command's options.
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	// No galopin command, 'run' and its engines included, may resolve a shim
	// an older 'galopin setup --default' put first on PATH as the real tool.
	stripShimsFromPath()
	var err error
	switch os.Args[1] {
	case "enroll":
		err = runEnroll(os.Args[2:])
	case "cloud-enroll":
		err = runCloudEnroll(os.Args[2:])
	case "auth":
		err = runAuth(os.Args[2:])
	case "serve":
		err = runServe(os.Args[2:])
	case "run":
		err = runRun(os.Args[2:])
	case "engine":
		err = runEngine(os.Args[2:])
	case "launch":
		err = runLaunch(os.Args[2:])
	case "setup":
		err = runSetup(os.Args[2:])
	case "status":
		err = runStatus(os.Args[2:])
	case "models":
		err = runModels(os.Args[2:])
	case "policy":
		err = runPolicy(os.Args[2:])
	case "reset":
		err = runReset(os.Args[2:])
	case "goose":
		err = runGoose(os.Args[2:])
	case toolsMCPCommand: // hidden: an agent's own settings start it
		err = runToolsMCP(os.Args[2:])
	case "connectors":
		err = runConnectors(os.Args[2:])
	case "files":
		err = runFiles(os.Args[2:])
	case "browser":
		err = runBrowser(os.Args[2:])
	case "service":
		err = runService(os.Args[2:])
	case "version", "-v", "--version":
		fmt.Println(agentVersion)
		return
	case "upgrade":
		err = runUpgrade(os.Args[2:])
	case "licenses":
		fmt.Print(thirdPartyLicenses)
		return
	case "-h", "-help", "--help", "help":
		fmt.Print(usage)
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s", os.Args[1], usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		var exit exitError
		if errors.As(err, &exit) {
			os.Exit(exit.code)
		}
		os.Exit(1)
	}
}

// flagSetWithHelp builds a FlagSet that reports errors like the stdlib but
// prints our own usage text, so every subcommand documents itself the same way.
func flagSetWithHelp(name string, usageText string) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	fs.Usage = func() { fmt.Fprint(os.Stderr, usageText) }
	return fs
}
