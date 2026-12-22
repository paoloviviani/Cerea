package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"galopin/internal/policy"
)

// parseOrNil reads KEY=ACTION values already validated once; nil on an error.
const policyUsage = `galopin policy — show or locally tighten this machine's policy.

Usage:
  galopin policy show [--creds PATH] [--state-dir PATH]
  galopin policy set [options] [--creds PATH] [--state-dir PATH]

'set' may only TIGHTEN the policy (it also lifts denies and re-allows file saving, below): turn files, file writes, the terminal, command
shell or agent tools off, lower maxTerminals, or add to the file deny list. This file is
never writable over the link (PROTOCOL.md §4); the local CLI keeps that
same one-way shape, so loosening anything back — files, terminal or
command shell or file writes back on, a higher maxTerminals, dropping a deny entry —
refuses and names the 'enroll' re-run that does it instead.

  --no-files          Turn the /code explorer off.
  --no-file-write     Stop the /code editor from saving files here.
  --allow-file-write  Let the /code editor save files here again (the default
                      on a fresh enroll; needs files on).
  --no-terminal       Turn the terminal off.
  --no-command-shell  Refuse every command whose template expands shell,
                      and every command whose shell is unknown.
  --no-agent-tools    Stop installing the session_* and schedule_* agent tools
                      into opencode (takes effect at the next 'run').
   --no-relayed-coordination  Refuse every request from this owner's other
                      computers to list, read, message or start sessions here
                      (relayed coordination, through Cerea; takes effect at
                      the next 'run').
   --no-project-config  Stop loading a repo's own opencode config (the default
                       on a fresh enroll; takes effect at the next 'run').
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
		credsPath, err = defaultCredsPath()
		if err != nil {
			return "", err
		}
	}
	return resolveStateDir(stateDir, credsPath), nil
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
	pol, err := policy.Load(filepath.Join(dir, policyFileName))
	if err != nil {
		return err
	}
	fmt.Println(filesPolicySummary(pol))
	fmt.Println(fileWritePolicySummary(pol))
	fmt.Println(terminalPolicySummary(pol))
	fmt.Println(commandShellPolicySummary(pol))
	fmt.Println(agentToolsPolicySummary(pol))
	fmt.Println(relayedCoordinationPolicySummary(pol))
	fmt.Println(projectConfigPolicySummary(pol, false))
	fmt.Println(backgroundSubagentsPolicySummary(pol))
	fmt.Println(remoteUpgradePolicySummary(pol))
	fmt.Println(permissionPolicySummary(pol))
	fmt.Printf("allowFreeModels: %v\n", pol.AllowFreeModels)
	fmt.Printf("allowEngineProviders: %v\n", pol.AllowEngineProviders)
	fmt.Printf("workspaceRoots: %v\n", pol.WorkspaceRoots)
	return nil
}

func runPolicySet(args []string) error {
	fs := flagSetWithHelp("policy set", policyUsage)
	var credsPath, stateDir string
	noFiles := fs.Bool("no-files", false, "")
	noFileWrite := fs.Bool("no-file-write", false, "")
	allowFileWrite := fs.Bool("allow-file-write", false, "")
	noTerminal := fs.Bool("no-terminal", false, "")
	noCommandShell := fs.Bool("no-command-shell", false, "")
	noAgentTools := fs.Bool("no-agent-tools", false, "")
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

	dir, err := policyStateDir(credsPath, stateDir)
	if err != nil {
		return err
	}
	path := filepath.Join(dir, policyFileName)
	pol, err := policy.Load(path)
	if err != nil {
		return err
	}

	changed := false
	if *noFileWrite && *allowFileWrite {
		return fmt.Errorf("policy set: --no-file-write and --allow-file-write contradict each other")
	}
	if *allowFileWrite {
		if *noFiles || !pol.FilesAllowed() {
			return fmt.Errorf("policy set: file saving needs the explorer on; re-enroll without --no-files first")
		}
		pol.FileWrite = policy.FileWriteAllowed
		changed = true
	}
	if *noFileWrite {
		pol.FileWrite = policy.FileWriteDenied
		changed = true
	}
	if *noFiles {
		pol.Files = policy.FilesOff
		changed = true
	}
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
	if *noRelayed {
		pol.RelayedCoordination = policy.TerminalDenied
		changed = true
	}
	if *noProjectConfig {
		pol.ProjectConfig = policy.TerminalDenied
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
			return fmt.Errorf("--max-terminals %d does not tighten the current cap of %d: re-run enroll with --max-terminals %d to raise it", *maxTerminals, current, *maxTerminals)
		}
		pol.MaxTerminals = *maxTerminals
		changed = true
	}
	if len(fileDeny) > 0 {
		pol.FileDeny = append(pol.FileDeny, fileDeny...)
		changed = true
	}
	if !changed {
		return fmt.Errorf("policy set: nothing to change (see 'galopin policy set -h')")
	}
	if err := policy.Save(path, pol); err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, filesPolicySummary(pol))
	fmt.Fprintln(os.Stderr, fileWritePolicySummary(pol))
	fmt.Fprintln(os.Stderr, terminalPolicySummary(pol))
	fmt.Fprintln(os.Stderr, commandShellPolicySummary(pol))
	fmt.Fprintln(os.Stderr, agentToolsPolicySummary(pol))
	fmt.Fprintln(os.Stderr, projectConfigPolicySummary(pol, false))
	fmt.Fprintln(os.Stderr, backgroundSubagentsPolicySummary(pol))
	fmt.Fprintln(os.Stderr, remoteUpgradePolicySummary(pol))
	fmt.Fprintln(os.Stderr, permissionPolicySummary(pol))
	return nil
}
