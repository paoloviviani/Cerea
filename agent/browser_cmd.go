package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"galopin/internal/mcpconn"
)

// `galopin browser`: the Cerea desktop app's browser panel, offered to the chat (ADR 0144). The app
// owns the browser; this installs Microsoft's Playwright MCP into galopin's own directory and
// offers it as the well-known local connector "cerea-playwright" through mcp.json, the same way any
// local connector is offered. galopin runs no browser of its own: browser_retire.go takes away what
// an older one set up.

// playwrightConnectorName is the managed entry: Playwright MCP.
const playwrightConnectorName = "cerea-playwright"

// legacyBrowserConnectorName is the entry of the runtime retired before it. It is removed at start,
// and never offered to an agent session as a connector.
const legacyBrowserConnectorName = "cerea-browser"

// isBrowserConnector reports whether a server name is a managed browser entry (the current one or
// the retired one a computer may still have). Neither is ever offered to an agent session.
func isBrowserConnector(name string) bool {
	return name == playwrightConnectorName || name == legacyBrowserConnectorName
}

// noOwnBrowser is what setup and enable say without the desktop app's connect file.
const noOwnBrowser = "this galopin no longer runs a browser of its own: use the Cerea browser extension (Resources, Connectors) or the Cerea desktop app"

const browserUsage = `galopin browser: the Cerea desktop app's browser, offered to the chat (Playwright MCP).

galopin no longer runs a browser of its own. To let Cerea browse in your own Chrome or Edge, use
the Cerea browser extension (Resources, Connectors); or use the Cerea desktop app, which runs these
commands by itself.

Usage:
  galopin browser setup   --connect-file PATH [--state-dir PATH] [--creds PATH] [--mcp-config PATH]
  galopin browser enable  --connect-file PATH [--state-dir PATH] [--creds PATH] [--mcp-config PATH]
  galopin browser mcp-launch --connect-file PATH [--state-dir PATH]
  galopin browser disable [--remove-profile] [--state-dir PATH] [--creds PATH] [--mcp-config PATH]
  galopin browser status  [--state-dir PATH] [--creds PATH] [--mcp-config PATH]

  setup    Check that Node (22.18 or newer) is installed and install a pinned @playwright/mcp
           into galopin's own directory (npm ci from a lockfile with sha512 hashes). No browser is
           installed, and nothing system-wide.
  enable   Offer the app's browser panel to Cerea as the local connector "cerea-playwright" (added
           to mcp.json). The entry starts 'galopin browser mcp-launch', which reads the app's
           per-start endpoint when the channel opens. That secret is never written to mcp.json.
  disable  Remove the connector from mcp.json, and the installed @playwright/mcp unless the desktop
           app set it up. A profile left by an older galopin is kept unless --remove-profile is given.
  status   Say whether the browser is installed, offered to Cerea and answering.

setup and enable need the app's connect file: give --connect-file, or run them on a computer the
app has already set up. Files live in <state dir>/browser (the state directory is
<config-dir>/galopin by default).
`

// browserEnv is everything `galopin browser` reaches outside itself, so the tests need no
// network, no Node and no browser.
type browserEnv struct {
	stateDir string
	mcpPath  string
	goos     string
	getenv   func(string) string
	lookPath func(string) (string, error)
	run      func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, error)
	check    func(ctx context.Context, cfg mcpconn.Config, name string) (*mcpconn.CheckResult, error)
	out      io.Writer
	// executable is galopin's own path (os.Executable); exec replaces this process with the command
	// (both swapped in tests).
	executable func() (string, error)
	exec       func(path string, argv, envv []string) error
}

func realBrowserEnv() *browserEnv {
	return &browserEnv{
		goos:     runtime.GOOS,
		getenv:   os.Getenv,
		lookPath: exec.LookPath,
		run: func(ctx context.Context, dir string, env []string, name string, args ...string) ([]byte, error) {
			cmd := exec.CommandContext(ctx, name, args...)
			cmd.Dir = dir
			cmd.Env = append(os.Environ(), env...)
			var buf bytes.Buffer
			cmd.Stdout, cmd.Stderr = &buf, &buf
			err := cmd.Run()
			return buf.Bytes(), err
		},
		check:      mcpconn.Check,
		out:        os.Stdout,
		executable: os.Executable,
		exec:       execReplace,
	}
}

// browserPaths are galopin's own browser files.
type browserPaths struct {
	dir string
	// The install, its output folder and what its setup learned.
	pwDir, pwCLI, pwOut, pwInfo string
	// What an older galopin left behind: the browsers it downloaded, the profiles (the user's
	// sign-ins), and the retired runtime's files.
	browsers, pwProfile, oldRuntime, oldProfile, oldKey, oldInfo string
}

func pathsFor(stateDir string) browserPaths {
	dir := filepath.Join(stateDir, "browser")
	return browserPaths{
		dir:    dir,
		pwDir:  filepath.Join(dir, "playwright-mcp"),
		pwCLI:  filepath.Join(dir, "playwright-mcp", "node_modules", "@playwright", "mcp", "cli.js"),
		pwOut:  filepath.Join(dir, "playwright-out"),
		pwInfo: filepath.Join(dir, "playwright.json"),

		browsers: filepath.Join(dir, "ms-playwright"), pwProfile: filepath.Join(dir, "playwright-profile"),
		oldRuntime: filepath.Join(dir, "runtime"), oldProfile: filepath.Join(dir, "profile"),
		oldKey: filepath.Join(dir, "key"), oldInfo: filepath.Join(dir, "browser.json"),
	}
}

func runBrowser(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprint(os.Stderr, browserUsage)
		if len(args) == 0 {
			return exitError{code: 2, err: fmt.Errorf("a subcommand is required")}
		}
		return nil
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	return runBrowserWith(ctx, realBrowserEnv(), args)
}

type browserFlags struct {
	connectorsOptions
	removeProfile bool
	connectFile   string
	// engine is only here so that `--engine playwright`, which older desktop apps pass, still works.
	engine string
}

func runBrowserWith(ctx context.Context, env *browserEnv, args []string) error {
	sub, rest := args[0], args[1:]
	fs := flagSetWithHelp("browser "+sub, browserUsage)
	var f browserFlags
	fs.StringVar(&f.creds, "creds", "", "")
	fs.StringVar(&f.stateDir, "state-dir", "", "")
	fs.StringVar(&f.mcpConfig, "mcp-config", "", "")
	// Options of the browser galopin used to run: read and ignored, so that an old command gets the
	// plain message and not "flag provided but not defined".
	for _, old := range []string{"headed", "headless", "no-sandbox"} {
		fs.Bool(old, false, "")
	}
	fs.BoolVar(&f.removeProfile, "remove-profile", false, "")
	fs.StringVar(&f.connectFile, "connect-file", "", "")
	fs.StringVar(&f.engine, "engine", "", "")
	if err := fs.Parse(rest); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected arguments: %s", strings.Join(fs.Args(), " "))
	}
	switch f.engine {
	case "", "playwright":
		// Playwright is the only browser: `--engine playwright` does nothing (older desktop apps pass it).
	default:
		return fmt.Errorf("--engine %q is not known: Playwright is the only browser engine, and --engine playwright is accepted for older apps; the old cerea engine is gone (ADR 0144)", f.engine)
	}
	if env.stateDir == "" {
		dir, err := connectorsStateDir(&f.connectorsOptions)
		if err != nil {
			return err
		}
		env.stateDir = dir
	}
	if env.mcpPath == "" {
		p, _, err := resolveMcpConfig(f.mcpConfig, env.getenv, env.stateDir)
		if err != nil {
			return err
		}
		env.mcpPath = p
	}
	switch sub {
	case "setup":
		return playwrightSetup(ctx, env, f)
	case "enable":
		return playwrightEnable(env, f)
	case "mcp-launch":
		return playwrightLaunch(env, f)
	case "disable":
		return browserDisable(env, f)
	case "status":
		return playwrightStatus(ctx, env)
	}
	return fmt.Errorf("unknown browser subcommand %q\n\n%s", sub, browserUsage)
}

func (e *browserEnv) say(format string, a ...any) { fmt.Fprintf(e.out, format+"\n", a...) }

var nodeVersionRE = regexp.MustCompile(`^v?(\d+)\.(\d+)`)

// Playwright MCP is tested on Node 22.18 and newer, and setup holds it to that.
const nodeMinMajor, nodeMinMinor = 22, 18

func nodeOK(v string) bool {
	m := nodeVersionRE.FindStringSubmatch(strings.TrimSpace(v))
	if m == nil {
		return false
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	return major > nodeMinMajor || (major == nodeMinMajor && minor >= nodeMinMinor)
}

// tighten makes an existing directory private to the user (0700), as it holds logins.
func tighten(dir string) {
	if st, err := os.Stat(dir); err == nil && st.IsDir() && st.Mode().Perm() != 0o700 {
		_ = os.Chmod(dir, 0o700)
	}
}

func tail(b []byte) []byte {
	if len(b) > 1500 {
		b = b[len(b)-1500:]
	}
	return bytes.TrimSpace(b)
}

func lastLine(b []byte) []byte {
	lines := bytes.Split(bytes.TrimSpace(b), []byte("\n"))
	return lines[len(lines)-1]
}

func firstNonEmpty(s ...string) string {
	for _, x := range s {
		if x != "" {
			return x
		}
	}
	return ""
}

type browserEntry struct {
	Command      string            `json:"command"`
	Args         []string          `json:"args"`
	Env          map[string]string `json:"env"`
	Description  string            `json:"description"`
	AllowedTools []string          `json:"allowedTools"`
	// Cwd is the working directory the child starts in: Playwright MCP allows file access under its
	// own working directory as well as --output-dir, so it is the output folder, the only root.
	Cwd string `json:"cwd,omitempty"`
}

func browserDisable(env *browserEnv, f browserFlags) error {
	p := pathsFor(env.stateDir)
	any := false
	for _, name := range []string{playwrightConnectorName, legacyBrowserConnectorName} {
		removed, err := editMcpServers(env.mcpPath, name, nil)
		if err != nil {
			return err
		}
		if removed {
			any = true
			env.say("Removed the local connector %q from %s.", name, env.mcpPath)
		}
	}
	if !any {
		env.say("The browser was not enabled: nothing to remove.")
	}
	_ = os.Remove(p.oldKey)
	// The desktop app's Playwright MCP stays. Without its connect file, what is installed served the
	// browser galopin used to run.
	if info, err := readPlaywrightInfo(p); err != nil || info.ConnectFile == "" {
		for _, path := range []string{p.pwDir, p.pwInfo} {
			if err := os.RemoveAll(path); err != nil {
				return err
			}
		}
	}
	for _, profile := range []string{p.oldProfile, p.pwProfile} {
		if f.removeProfile {
			if _, err := os.Stat(profile); err != nil {
				continue
			}
			if err := os.RemoveAll(profile); err != nil {
				return err
			}
			env.say("Removed the profile %s (its logins are gone).", profile)
		} else if _, err := os.Stat(profile); err == nil {
			env.say("The profile %s is kept (its logins stay); --remove-profile deletes it.", profile)
		}
	}
	return nil
}
