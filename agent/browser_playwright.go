package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"galopin/internal/mcpconn"
	"galopin/internal/pwmcp"
)

// The Playwright engine (ADR 0144): Microsoft's @playwright/mcp, driven by the chat model itself,
// attached to the desktop app's browser panel and offered to Cerea as the managed local connector
// "cerea-playwright". galopin owns the ceiling: which tools exist, no capability groups, no
// page-registered tools and its own output folder. Cerea owns the judgement (approvals), not this file.

// playwrightTools is the ceiling: Playwright MCP 0.0.87's core and tabs tools, less the three
// that cannot be offered to a model: browser_run_code_unsafe (arbitrary code in the process on this
// machine), browser_network_request (full request headers, cookies and Authorization included),
// and browser_close (nothing a task needs). Launched without --caps, the opt-in groups
// (coordinate clicks, cookies and storage, network routing, devtools) do not exist at all.
var playwrightTools = []string{
	"browser_snapshot", "browser_find", "browser_console_messages", "browser_network_requests",
	"browser_take_screenshot", "browser_wait_for", "browser_navigate", "browser_navigate_back",
	"browser_click", "browser_type", "browser_press_key", "browser_fill_form",
	"browser_select_option", "browser_hover", "browser_drag", "browser_drop",
	"browser_file_upload", "browser_handle_dialog", "browser_evaluate", "browser_tabs",
	"browser_resize", "browser_emulate_media",
}

// playwrightRefused are the tools a managed entry must never list, whatever else changes.
var playwrightRefused = []string{"browser_run_code_unsafe", "browser_network_request", "browser_close"}

// playwrightInfo is what `setup` learned, kept in playwright.json.
type playwrightInfo struct {
	Node    string `json:"node"`
	NodeVer string `json:"nodeVersion"`
	// MCP is the @playwright/mcp version installed.
	MCP string `json:"mcp"`
	// ConnectFile is the file the desktop app writes its browser's per-start endpoint to. A
	// playwright.json without one is from a galopin that ran a browser of its own.
	ConnectFile string `json:"connectFile,omitempty"`
}

// desktopConnectFile is the desktop app's endpoint file: given on the command line, or already
// recorded by an earlier setup. Without one there is no browser to offer.
func desktopConnectFile(p browserPaths, f browserFlags) (string, error) {
	cf := f.connectFile
	if cf == "" {
		if pw, err := readPlaywrightInfo(p); err == nil {
			cf = pw.ConnectFile
		}
	}
	if cf == "" {
		return "", errors.New(noOwnBrowser)
	}
	if !filepath.IsAbs(cf) {
		return "", errors.New("--connect-file needs an absolute path")
	}
	return cf, nil
}

func playwrightMCPVersion() string {
	var p struct {
		Dependencies map[string]string `json:"dependencies"`
	}
	_ = json.Unmarshal(pwmcp.PackageJSON, &p)
	return p.Dependencies["@playwright/mcp"]
}

func installedPlaywrightMCP(p browserPaths) string {
	b, err := os.ReadFile(filepath.Join(p.pwDir, "node_modules", "@playwright", "mcp", "package.json"))
	if err != nil {
		return ""
	}
	var v struct {
		Version string `json:"version"`
	}
	_ = json.Unmarshal(b, &v)
	return v.Version
}

// playwrightSetup installs Playwright MCP for the desktop app's browser panel.
func playwrightSetup(ctx context.Context, env *browserEnv, f browserFlags) error {
	p := pathsFor(env.stateDir)
	connectFile, err := desktopConnectFile(p, f)
	if err != nil {
		return err
	}
	node, err := env.lookPath("node")
	if err != nil {
		return errors.New("Node.js is not installed (or not on PATH). The Playwright engine needs Node 22.18 or newer: install it from https://nodejs.org or with your package manager, then run this again. galopin installs nothing system-wide")
	}
	out, err := env.run(ctx, "", nil, node, "--version")
	if err != nil {
		return fmt.Errorf("could not run %s --version: %w", node, err)
	}
	version := strings.TrimSpace(string(out))
	if !nodeOK(version) {
		return fmt.Errorf("Node %s is too old: the Playwright engine needs Node %d.%d or newer", version, nodeMinMajor, nodeMinMinor)
	}
	npm, err := env.lookPath("npm")
	if err != nil {
		return errors.New("npm is not installed (it normally comes with Node.js); the engine is installed with it")
	}
	env.say("Node %s at %s", version, node)

	if err := os.MkdirAll(p.pwDir, 0o700); err != nil {
		return err
	}
	tighten(p.dir)
	if err := writeFileAtomic(filepath.Join(p.pwDir, "package.json"), pwmcp.PackageJSON, 0o600); err != nil {
		return err
	}
	// The lock carries each tarball's sha512: `npm ci` installs those exact artifacts or fails.
	if err := writeFileAtomic(filepath.Join(p.pwDir, "package-lock.json"), pwmcp.Lock, 0o600); err != nil {
		return err
	}
	pinned := playwrightMCPVersion()
	// package.json alone is not the install: without cli.js nothing runs, so it is installed again.
	_, cliErr := os.Stat(p.pwCLI)
	if pinned != "" && cliErr == nil && installedPlaywrightMCP(p) == pinned {
		env.say("@playwright/mcp %s is already installed", pinned)
	} else {
		env.say("Installing @playwright/mcp %s (npm ci from a lockfile with sha512 hashes, into %s) ...", pinned, p.pwDir)
		if out, err := env.run(ctx, p.pwDir, nil, npm, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"); err != nil {
			return fmt.Errorf("npm install failed: %w\n%s", err, tail(out))
		}
	}

	info := playwrightInfo{Node: node, NodeVer: version, MCP: pinned, ConnectFile: connectFile}
	body, _ := json.MarshalIndent(info, "", "\t")
	if err := writeFileAtomic(p.pwInfo, append(body, '\n'), 0o600); err != nil {
		return err
	}
	env.say("Playwright will drive the Cerea desktop app's browser panel (%s). No browser was installed.", connectFile)
	env.say("Done. Next: galopin browser enable")
	return nil
}

func readPlaywrightInfo(p browserPaths) (*playwrightInfo, error) {
	b, err := os.ReadFile(p.pwInfo)
	if err != nil {
		return nil, errors.New("the Playwright engine is not set up yet: run 'galopin browser setup' first")
	}
	var info playwrightInfo
	if err := json.Unmarshal(b, &info); err != nil {
		return nil, fmt.Errorf("%s is unreadable: run 'galopin browser setup' again", p.pwInfo)
	}
	return &info, nil
}

func playwrightEnable(env *browserEnv, f browserFlags) error {
	p := pathsFor(env.stateDir)
	connectFile, err := desktopConnectFile(p, f)
	if err != nil {
		return err
	}
	if _, err := readPlaywrightInfo(p); err != nil {
		return err
	}
	if _, err := os.Stat(p.pwCLI); err != nil {
		return errors.New("the Playwright engine is not installed: run 'galopin browser setup' first")
	}
	return playwrightEnableDesktop(env, p, connectFile)
}

// playwrightEnableDesktop registers the engine in connect mode: Playwright drives the Cerea desktop
// app's own browser panel, reached through the endpoint file the app rewrites at each start. The
// entry runs galopin itself ('browser mcp-launch'), so mcp.json holds the file's path and never the
// secret in it.
func playwrightEnableDesktop(env *browserEnv, p browserPaths, connectFile string) error {
	info, _ := readPlaywrightInfo(p)
	exe, err := env.executable()
	if err != nil {
		return fmt.Errorf("could not find galopin's own path: %w", err)
	}
	tighten(p.dir)
	if err := os.MkdirAll(p.pwOut, 0o700); err != nil {
		return err
	}
	tighten(p.pwOut)
	if info != nil && info.ConnectFile != connectFile {
		info.ConnectFile = connectFile
		body, _ := json.MarshalIndent(info, "", "\t")
		if err := writeFileAtomic(p.pwInfo, append(body, '\n'), 0o600); err != nil {
			return err
		}
	}
	entry := browserEntry{
		Command:      exe,
		Args:         []string{"browser", "mcp-launch", "--connect-file", connectFile, "--state-dir", env.stateDir},
		Env:          map[string]string{},
		Description:  "Browser for Cerea's chat, Playwright MCP in the Cerea desktop app (managed by 'galopin browser'; do not edit)",
		AllowedTools: playwrightTools,
		Cwd:          p.pwOut,
	}
	raw, _ := json.Marshal(entry)
	// What an older galopin set up goes first.
	retireStandaloneBrowser(env.mcpPath, env.stateDir, env.say)
	if _, err := editMcpServers(env.mcpPath, playwrightConnectorName, raw); err != nil {
		return err
	}
	env.say("Enabled the local connector %q in %s (the Cerea desktop app's browser panel).", playwrightConnectorName, env.mcpPath)
	env.say("Downloads and screenshots go to %s", p.pwOut)
	env.say("Open the desktop app for the browser to answer.")
	return nil
}

// playwrightLaunch is what the desktop-mode entry runs ('galopin browser mcp-launch'): at channel
// open it reads the app's per-start endpoint and replaces itself with the pinned Playwright MCP,
// which attaches over `ws+unix://<socket>:/cdp/<secret>` (no debugging port exists). The endpoint is
// handed over in the environment of that one process (never its arguments) and is never printed, logged or stored here.
func playwrightLaunch(env *browserEnv, f browserFlags) error {
	if f.connectFile == "" || !filepath.IsAbs(f.connectFile) {
		return errors.New("mcp-launch needs --connect-file with an absolute path")
	}
	p := pathsFor(env.stateDir)
	info, err := readPlaywrightInfo(p)
	if err != nil {
		return err
	}
	if _, err := os.Stat(p.pwCLI); err != nil {
		return errors.New("the Playwright engine is not installed: run 'galopin browser setup' first")
	}
	raw, err := os.ReadFile(f.connectFile)
	if err != nil {
		return errors.New("the Cerea desktop app's browser is not available: open the app (it writes its browser's address when it starts), then try again")
	}
	endpoint := strings.TrimSpace(string(raw))
	if !strings.HasPrefix(endpoint, "ws+unix://") || strings.ContainsAny(endpoint, " \t\r\n\x00") {
		return errors.New("the Cerea desktop app's browser address file is not in the expected form: restart the app")
	}
	if err := os.MkdirAll(p.pwOut, 0o700); err != nil {
		return err
	}
	tighten(p.pwOut)
	// By environment, not argv: any local user can read a process's arguments with ps (macOS, Linux
	// without hidepid), but not its environment. @playwright/mcp reads PLAYWRIGHT_MCP_CDP_ENDPOINT.
	// Playwright MCP also allows file access under its working directory: make that the output folder,
	// the only root.
	if err := os.Chdir(p.pwOut); err != nil {
		return err
	}
	argv := []string{info.Node, p.pwCLI, "--no-webmcp", "--output-dir", p.pwOut}
	envv := []string{}
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "PLAYWRIGHT_MCP_CDP_ENDPOINT=") {
			envv = append(envv, kv)
		}
	}
	return env.exec(info.Node, argv, append(envv, "PLAYWRIGHT_MCP_CDP_ENDPOINT="+endpoint))
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func playwrightStatus(ctx context.Context, env *browserEnv) error {
	p := pathsFor(env.stateDir)
	line := func(k, v string) { env.say("%-12s %s", k+":", v) }
	line("browser", "the Cerea desktop app's, through Playwright MCP")
	var entry *mcpconn.Entry
	if entries, err := mcpconn.Load(env.mcpPath, os.LookupEnv); err == nil {
		for _, e := range entries {
			switch {
			case isStandaloneBrowser(e.Name, e.Args) && writtenByGalopin(deref(e.Description), e.Args, env.stateDir):
				line("old browser", fmt.Sprintf("%q is a browser an older galopin ran; it is not offered to Cerea, and galopin removes it when it starts", e.Name))
			case isStandaloneBrowser(e.Name, e.Args):
				line("other server", fmt.Sprintf("%q was not written by galopin; it is not offered to Cerea, because that name is kept for the Cerea browser", e.Name))
			case e.Name == playwrightConnectorName:
				entry = e
			}
		}
	}
	if v := installedPlaywrightMCP(p); v == "" {
		line("playwright", "not installed (run 'galopin browser setup')")
	} else if v != playwrightMCPVersion() {
		line("playwright", "@playwright/mcp "+v+" (this galopin pins "+playwrightMCPVersion()+"; run setup)")
	} else {
		line("playwright", "@playwright/mcp "+v)
	}
	if entry == nil {
		line("registered", "no ("+noOwnBrowser+")")
		return nil
	}
	if entry.Invalid != "" {
		line("registered", "yes, but invalid: "+entry.Invalid)
		return nil
	}
	state := "yes, in the Cerea desktop app's browser panel"
	if entry.Disabled {
		state = "yes, but disabled in mcp.json"
	}
	line("registered", state+" ("+env.mcpPath+")")
	if entry.Disabled {
		return nil
	}
	cctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	res, err := env.check(cctx, mcpconn.Config{Path: env.mcpPath, StateDir: env.stateDir, Logf: func(string, ...any) {}}, playwrightConnectorName)
	if err != nil {
		line("responding", "no: "+err.Error())
		return exitError{code: 1, err: errors.New("the Playwright engine does not answer")}
	}
	have := map[string]bool{}
	for _, t := range res.Tools {
		have[t] = true
	}
	var missing []string
	for _, t := range []string{"browser_navigate", "browser_snapshot", "browser_click"} {
		if !have[t] {
			missing = append(missing, t)
		}
	}
	if len(missing) > 0 {
		line("responding", "yes, but without "+strings.Join(missing, ", "))
		return exitError{code: 1, err: errors.New("the Playwright engine is missing tools")}
	}
	line("responding", fmt.Sprintf("yes (%s %s, %d tools)", res.ServerName, res.ServerVersion, len(res.Tools)))
	return nil
}
