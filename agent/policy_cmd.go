package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"galopin/internal/policy"
)

// parseOrNil reads KEY=ACTION values already validated once; nil on an error.
const policyUsage = `galopin policy — show or locally tighten this machine's policy.

Usage:
  galopin policy show [--creds PATH] [--state-dir PATH]
  galopin policy set [options] [--creds PATH] [--state-dir PATH]

'set' may only TIGHTEN the policy (it also lifts denies, below): turn the terminal, command
shell, agent tools or Vibe's web search off, lower maxTerminals, or add to the file deny list. This file is
never writable over the link (PROTOCOL.md §4); the local CLI keeps that
same one-way shape, so loosening anything back — terminal or
command shell back on, a higher maxTerminals, dropping a deny entry —
refuses: pairing the computer again turns terminals (at most 8), the command
shell, agent tools and background subagents back on.

  --no-files, --no-file-write, --allow-file-write
                      Do nothing (accepted so that old commands still run): you
                      can always browse and edit this computer's workspaces
                      from Cerea.
  --no-terminal       Turn the terminal off.
  --no-command-shell  Refuse every command whose template expands shell,
                      and every command whose shell is unknown.
  --no-agent-tools    Stop installing the session_* and schedule_* agent tools
                      into opencode (takes effect at the next 'run').
  --no-vibe-search    Do not let Vibe search the web with your Mistral account
                      (takes effect at the next 'run').
   --no-relayed-coordination  Refuse every request from this owner's other
                      computers to list, read, message or start sessions here
                      (relayed coordination, through Cerea; takes effect at
                      the next 'run').
   --no-remote-upgrade  Stop Cerea's Upgrade button from upgrading galopin here
                       (allowed on a fresh enroll; takes effect at the next 'run').
                       'enroll --allow-remote-upgrade' turns it back on.
   --no-background-subagents  Stop allowing background subagents (they are
                       allowed on a fresh enroll; takes effect at the next 'run').
   --no-auto-accept    Does nothing (accepted for one more release): auto-accept
                       no longer exists.
   --deny CLASS        Refuse a permission class on this machine whatever the
                       session's word (edit, command, web, outside, secrets,
                       agents, tools; repeatable). Advanced: the user's own
                       word (Plan, Ask, Allow, Auto) decides everything else.
   --no-deny CLASS     Lift a local deny (a loosening 'set' allows: the
                       deny is the owner's own refuse-only setting).
   --limit, --permission-max, --permission-rule  Retired (ADR 0109): accepted
                       and ignored with a warning for one more release.
   --no-safe-dir PATH  Remove PATH from this machine's safe directories — the
                       directories outside the workspace whose contents never
                       ask (repeatable). A local set may only remove: adding
                       one needs 'enroll --safe-dir'.
   --max-terminals N   Lower the concurrent-terminal cap (must be less than
                       the current value).
  --file-deny GLOB    Add GLOB to the deny list (repeatable).
  --creds PATH        Credential file (default <config-dir>/galopin/credentials.json).
  --state-dir PATH    Where policy.json lives (default: beside --creds).
`

func runPolicy(args []string) error {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, policyUsage)
		return fmt.Errorf("policy: expected 'show' or 'set'")
	}
	switch args[0] {
	case "show":
		return runPolicyShow(args[1:])
	case "set":
		return runPolicySet(args[1:])
	case "-h", "-help", "--help", "help":
		fmt.Print(policyUsage)
		return nil
	default:
		return fmt.Errorf("policy: unknown subcommand %q (want 'show' or 'set')", args[0])
	}
}

// policyStateDir resolves where policy.json lives: --state-dir if given,
// else beside --creds (or the default creds path) — the same rule 'run'
// itself uses.
func policyStateDir(credsPath, stateDir string) (string, error) {
	if credsPath == "" && stateDir == "" {
		var err error
		credsPath, err = pickCredsPath("")
		if err != nil {
			return "", err
		}
	}
	return resolveStateDir(stateDir, credsPath), nil
}

// engineOfCreds is the engine the pairing records ("" for opencode, or none).
func engineOfCreds(creds *credentials) string {
	if creds == nil {
		return ""
	}
	return creds.Engine
}

// filesLine is what show and set say about files. A connectors-only computer
// has no workspaces, so it also drops the note about an old file setting.
func filesLine(pol *policy.Policy, creds *credentials) string {
	if creds == nil || creds.Mode != modeConnectors {
		return filesPolicySummary(*pol)
	}
	pol.Permission.Notices = slices.DeleteFunc(pol.Permission.Notices, func(n string) bool {
		return n == policy.FileSwitchesIgnoredNotice
	})
	return "Files: this computer only serves connectors, so Cerea cannot browse folders on it."
}

func runPolicyShow(args []string) error {
	fs := flagSetWithHelp("policy show", policyUsage)
	var credsPath, stateDir string
	fs.StringVar(&credsPath, "creds", "", "")
	fs.StringVar(&stateDir, "state-dir", "", "")
	if err := fs.Parse(args); err != nil {
		return err
	}
	dir, err := policyStateDir(credsPath, stateDir)
	if err != nil {
		return err
	}
	// The computer's own pairing, for what an older policy.json leaves to opencode.json.
	if credsPath == "" && stateDir != "" {
		credsPath = filepath.Join(dir, "credentials.json")
	} else if credsPath == "" {
		credsPath, _ = defaultCredsPath()
	}
	creds, err := loadCredentials(credsPath)
	if err != nil {
		creds = nil
	}
	pol, err := loadMachinePolicy(dir, creds)
	if err != nil {
		return err
	}
	fmt.Println(filesLine(&pol, creds))
	fmt.Println(terminalPolicySummary(pol))
	fmt.Println(commandShellPolicySummary(pol))
	fmt.Println(agentToolsPolicySummary(pol))
	fmt.Println(relayedCoordinationPolicySummary(pol))
	printLine(os.Stdout, projectConfigPolicySummary(pol, engineOfCreds(creds)))
	fmt.Println(backgroundSubagentsPolicySummary(pol))
	fmt.Println(remoteUpgradePolicySummary(pol))
	fmt.Println(permissionPolicySummary(pol))
	fmt.Printf("allowFreeModels: %v\n", pol.AllowFreeModels)
	fmt.Printf("allowEngineProviders: %v\n", pol.OwnProviders())
	fmt.Printf("noVibeSearch: %v\n", pol.NoVibeSearch)
	fmt.Printf("models outside the gateway allowed: %v\n", pol.OutsideModelsAllowed())
	fmt.Printf("workspaceRoots: %v\n", pol.WorkspaceRoots)
	return nil
}

func runPolicySet(args []string) error {
	fs := flagSetWithHelp("policy set", policyUsage)
	var credsPath, stateDir string
	for _, name := range retiredFileFlags {
		fs.Bool(name, false, "")
	}
	noTerminal := fs.Bool("no-terminal", false, "")
	noCommandShell := fs.Bool("no-command-shell", false, "")
	noAgentTools := fs.Bool("no-agent-tools", false, "")
	noVibeSearch := fs.Bool("no-vibe-search", false, "")
	noRelayed := fs.Bool("no-relayed-coordination", false, "")
	noProjectConfig := fs.Bool("no-project-config", false, "")
	noBackground := fs.Bool("no-background-subagents", false, "")
	noRemoteUpgrade := fs.Bool("no-remote-upgrade", false, "")
	noAutoAccept := fs.Bool("no-auto-accept", false, "")
	var permMax, permRules, limits, denyAdd, denyDrop []string
	fs.Var(stringListFlag{&denyAdd}, "deny", "")
	fs.Var(stringListFlag{&denyDrop}, "no-deny", "")
	fs.Var(stringListFlag{&limits}, "limit", "")
	fs.Var(stringListFlag{&permMax}, "permission-max", "")
	fs.Var(stringListFlag{&permRules}, "permission-rule", "")
	var noSafeDirs []string
	fs.Var(stringListFlag{&noSafeDirs}, "no-safe-dir", "")
	maxTerminals := fs.Int("max-terminals", 0, "")
	var fileDeny []string
	fs.Var(stringListFlag{&fileDeny}, "file-deny", "")
	fs.StringVar(&credsPath, "creds", "", "")
	fs.StringVar(&stateDir, "state-dir", "", "")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("policy set: unexpected arguments: %v", fs.Args())
	}
	if *noProjectConfig {
		return errors.New("policy set: --no-project-config was removed: a project's own opencode setup is always loaded, " +
			"and nothing was changed (on a computer that keeps opencode's own providers, it loads once the computer is paired again)")
	}

	dir, err := policyStateDir(credsPath, stateDir)
	if err != nil {
		return err
	}
	path := filepath.Join(dir, policyFileName)
	pol, err := policy.Load(path)
	if err != nil {
		return err
	}
	// Only for what is printed: a set works without a readable pairing.
	if credsPath == "" && stateDir != "" {
		credsPath = filepath.Join(dir, "credentials.json")
	} else if credsPath == "" {
		credsPath, _ = defaultCredsPath()
	}
	creds, err := loadCredentials(credsPath)
	if err != nil {
		creds = nil
	}

	changed := false
	if *noTerminal {
		pol.Terminal = policy.TerminalDenied
		changed = true
	}
	if *noCommandShell {
		pol.CommandShell = policy.TerminalDenied
		changed = true
	}
	if *noAgentTools {
		pol.AgentTools = policy.TerminalDenied
		changed = true
	}
	if *noVibeSearch {
		pol.NoVibeSearch = true
		changed = true
	}
	if *noRelayed {
		pol.RelayedCoordination = policy.TerminalDenied
		changed = true
	}
	if *noBackground {
		pol.BackgroundSubagents = policy.TerminalDenied
		changed = true
	}
	if *noRemoteUpgrade {
		pol.RemoteUpgrade = policy.TerminalDenied
		changed = true
	}
	if *noAutoAccept {
		fmt.Fprintln(os.Stderr, "warning: --no-auto-accept does nothing any more: auto-accept was replaced by the Deny / Ask / Allow selector, and there is no machine setting for it to turn off.")
	}
	set := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { set[f.Name] = true })
	retiredFiles := retiredFileFlagNotice(set)
	if retiredFiles != "" {
		fmt.Fprintln(os.Stderr, "warning: "+retiredFiles)
	}
	for _, n := range retiredFlagNotices(limits, permMax, permRules) {
		fmt.Fprintln(os.Stderr, "warning: "+n)
	}
	if len(denyAdd) > 0 {
		cs, err := parseDenyFlags("deny", denyAdd)
		if err != nil {
			return err
		}
		changed = pol.Permission.AddDeny(cs...) || changed
		if !changed {
			fmt.Fprintln(os.Stderr, "note: those classes are already denied.")
			changed = true
		}
	}
	if len(denyDrop) > 0 {
		cs, err := parseDenyFlags("no-deny", denyDrop)
		if err != nil {
			return err
		}
		if !pol.Permission.RemoveDeny(cs...) {
			return fmt.Errorf("--no-deny: none of those classes is denied here")
		}
		changed = true
	}
	if len(noSafeDirs) > 0 {
		effective := pol.Permission.EffectiveSafeDirs()
		dropped := map[string]bool{}
		for _, d := range noSafeDirs {
			found := false
			for _, have := range effective {
				found = found || have == d
			}
			if !found {
				return fmt.Errorf("--no-safe-dir %s is not among this machine's safe directories (%s): nothing to remove", d,
					strings.Join(policy.DisplaySafeDirs(effective), ", "))
			}
			dropped[d] = true
		}
		kept := make([]string, 0, len(effective))
		for _, d := range effective {
			if !dropped[d] {
				kept = append(kept, d)
			}
		}
		// The list is written explicitly even when it shrinks to none: an
		// absent field reads as the default list again.
		pol.Permission.SafeDirs = &kept
		changed = true
	}
	if *maxTerminals != 0 {
		current := pol.EffectiveMaxTerminals()
		if *maxTerminals >= current {
			return fmt.Errorf("--max-terminals %d does not tighten the current cap of %d: pairing the computer again sets the cap back to %d", *maxTerminals, current, policy.DefaultMaxTerminals)
		}
		pol.MaxTerminals = *maxTerminals
		changed = true
	}
	if len(fileDeny) > 0 {
		pol.FileDeny = append(pol.FileDeny, fileDeny...)
		changed = true
	}
	if !changed && retiredFiles != "" {
		return nil
	}
	if !changed {
		return fmt.Errorf("policy set: nothing to change (see 'galopin policy set -h')")
	}
	if err := policy.Save(path, pol); err != nil {
		return err
	}
	// Said as run and policy show read it; the file keeps only what was set.
	if shown, err := loadMachinePolicy(dir, creds); err == nil {
		pol = shown
	}
	fmt.Fprintln(os.Stderr, filesLine(&pol, creds))
	fmt.Fprintln(os.Stderr, terminalPolicySummary(pol))
	fmt.Fprintln(os.Stderr, commandShellPolicySummary(pol))
	fmt.Fprintln(os.Stderr, agentToolsPolicySummary(pol))
	printLine(os.Stderr, projectConfigPolicySummary(pol, engineOfCreds(creds)))
	fmt.Fprintln(os.Stderr, backgroundSubagentsPolicySummary(pol))
	fmt.Fprintln(os.Stderr, remoteUpgradePolicySummary(pol))
	fmt.Fprintln(os.Stderr, permissionPolicySummary(pol))
	return nil
}
