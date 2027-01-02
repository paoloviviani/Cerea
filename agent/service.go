package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"galopin/packaging"
)

const serviceUsage = `galopin service — keep 'galopin run' going: start at login, restart if it stops.

Usage:
  galopin service install [-- RUN FLAGS...]
  galopin service restart
  galopin service uninstall
  galopin service status

install   Linux: writes the systemd user unit ~/.config/systemd/user/galopin.service,
          enables and starts it. macOS: writes the LaunchAgent
          ~/Library/LaunchAgents/org.cerea.galopin.plist and starts it. The service
          runs THIS galopin binary as 'galopin run'. Flags after -- are passed to
          'galopin run' (for example: install -- --backend acp --acp-command "my-agent acp"
          --machine-name laptop); without any, the service runs a plain 'galopin run',
          which uses what 'enroll' recorded. Running it again updates the service and
          restarts it.
restart   Restarts the service as it is installed, for example after an upgrade by hand.
          An agent's turn under way is cut off.
uninstall Stops the service and removes its file.
status    Whether it is installed and running, and where its log is.

Not for containers (restart them with 'docker run -d --restart unless-stopped').
There is no Windows build of galopin; use WSL.
`

const (
	unitName     = "galopin.service"
	launchdLabel = "org.cerea.galopin"
)

// serviceEnv is everything 'galopin service' reaches outside itself. systemctl, loginctl and
// launchctl are found on PATH, so a test puts fakes there.
type serviceEnv struct {
	goos string
	home string
	exe  string // the galopin binary the service runs
	uid  int
	user string
	out  io.Writer
}

func realServiceEnv() (*serviceEnv, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	name := os.Getenv("USER")
	if name == "" {
		if u, err := user.Current(); err == nil {
			name = u.Username
		}
	}
	return &serviceEnv{goos: runtime.GOOS, home: home, exe: exe, uid: os.Getuid(), user: name, out: os.Stdout}, nil
}

func runService(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprint(os.Stderr, serviceUsage)
		if len(args) == 0 {
			return exitError{code: 2, err: fmt.Errorf("service: want install, restart, uninstall or status")}
		}
		return nil
	}
	env, err := realServiceEnv()
	if err != nil {
		return err
	}
	return env.dispatch(args)
}

func (e *serviceEnv) dispatch(args []string) error {
	switch args[0] {
	case "install":
		runArgs := args[1:]
		if len(runArgs) > 0 && runArgs[0] == "--" {
			runArgs = runArgs[1:]
		}
		if len(runArgs) > 0 && !strings.HasPrefix(runArgs[0], "-") {
			return fmt.Errorf("service install: unexpected argument %q; flags for 'galopin run' go after --", runArgs[0])
		}
		return e.install(runArgs)
	case "restart":
		if len(args) > 1 {
			return fmt.Errorf("service restart: unexpected arguments: %v (to change the service's flags: galopin service install -- FLAGS...)", args[1:])
		}
		return e.restart()
	case "uninstall":
		if len(args) > 1 {
			return fmt.Errorf("service uninstall: unexpected arguments: %v", args[1:])
		}
		return e.uninstall()
	case "status":
		if len(args) > 1 {
			return fmt.Errorf("service status: unexpected arguments: %v", args[1:])
		}
		return e.status()
	}
	return fmt.Errorf("service: unknown subcommand %q (want install, restart, uninstall or status)", args[0])
}

// guard refuses the places a service does not belong.
func (e *serviceEnv) guard() error {
	switch e.goos {
	case "linux":
		if inContainer() {
			return fmt.Errorf("this is a container: no service here. Run it detached instead: docker run -d --restart unless-stopped … (see the Pair a computer dialog)")
		}
	case "darwin":
		// A LaunchAgent is what the service is on a Mac.
	default:
		return fmt.Errorf("no service for %s: galopin is built for Linux and macOS only (on Windows, use WSL and run this there)", e.goos)
	}
	return nil
}

func (e *serviceEnv) say(format string, a ...any) { fmt.Fprintf(e.out, format+"\n", a...) }

// ctl runs a service manager command and returns its combined output.
func (e *serviceEnv) ctl(name string, args ...string) (string, error) {
	out, err := exec.Command(name, args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func (e *serviceEnv) unitPath() string {
	return filepath.Join(e.home, ".config", "systemd", "user", unitName)
}

// connectorPlist is the LaunchAgent the retired Cerea connector app installed.
// REMOVE AFTER v0.69.0: kept only so old connector installs are told to remove it (ADR 0124).
func connectorPlist(home string) string {
	return filepath.Join(home, "Library", "LaunchAgents", "org.cerea.connector.plist")
}

// connectorLeftover reports whether that connector LaunchAgent is still on this Mac.
// REMOVE AFTER v0.69.0 (see connectorPlist).
func connectorLeftover(home string) bool {
	_, err := os.Stat(connectorPlist(home))
	return err == nil
}

func (e *serviceEnv) plistPath() string {
	return filepath.Join(e.home, "Library", "LaunchAgents", launchdLabel+".plist")
}
func (e *serviceEnv) logPath() string { return filepath.Join(e.home, "Library", "Logs", "galopin.log") }
func (e *serviceEnv) launchTarget() string {
	return "gui/" + strconv.Itoa(e.uid) + "/" + launchdLabel
}

func (e *serviceEnv) install(runArgs []string) error {
	if err := e.guard(); err != nil {
		return err
	}
	// The retired Cerea connector app runs its own galopin under this LaunchAgent label: two copies
	// on one pairing would fight over it, so the service is refused until the connector is removed.
	if e.goos == "darwin" && connectorLeftover(e.home) {
		return fmt.Errorf("the Cerea connector app is retired and its LaunchAgent is still installed (%s): remove the connector first (the Cerea desktop app offers to), then install the service again", connectorPlist(e.home))
	}
	if e.goos == "darwin" {
		if err := refuseAppPairingService(runArgs); err != nil {
			return err
		}
		return e.installLaunchd(runArgs)
	}
	return e.installSystemd(runArgs)
}

func (e *serviceEnv) installSystemd(runArgs []string) error {
	if _, err := exec.LookPath("systemctl"); err != nil {
		return fmt.Errorf("systemctl not found: this computer has no systemd. Keep 'galopin run' going another way (tmux, or your init system)")
	}
	wasActive := false
	if _, err := e.ctl("systemctl", "--user", "is-active", "--quiet", unitName); err == nil {
		wasActive = true
	}
	path := e.unitPath()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if err := writeFileAtomic(path, []byte(renderSystemdUnit(packaging.SystemdUnit(), e.exe, runArgs)), 0o644); err != nil {
		return err
	}
	e.say("Wrote %s", path)
	if out, err := e.ctl("systemctl", "--user", "daemon-reload"); err != nil {
		return fmt.Errorf("systemctl --user daemon-reload: %v: %s%s", err, out, noUserBusHint(out))
	}
	if out, err := e.ctl("systemctl", "--user", "enable", "--now", unitName); err != nil {
		return fmt.Errorf("systemctl --user enable --now galopin: %v: %s", err, out)
	}
	if wasActive {
		if out, err := e.ctl("systemctl", "--user", "restart", unitName); err != nil {
			return fmt.Errorf("systemctl --user restart galopin: %v: %s", err, out)
		}
		e.say("galopin was already running as a service: restarted it with the new settings.")
	} else {
		e.say("galopin now starts when you log in and restarts if it stops. Started it.")
	}
	e.say("If a 'galopin run' is still open in a terminal, stop it (Ctrl-C): only one galopin can run per pairing, so the service stops with 'another galopin is already running' until you do.")
	e.say("Log: journalctl --user -u galopin -f")
	e.lingerHint()
	return nil
}

// lingerHint says how to keep the service running with nobody logged in, when linger is off.
func (e *serviceEnv) lingerHint() {
	if e.lingerOn() {
		return
	}
	name := e.user
	if name == "" {
		name = "$USER"
	}
	e.say("")
	e.say("It stops when you log out and starts again at your next login. To keep it running with nobody logged in (a server), run once (may need sudo):")
	e.say("  loginctl enable-linger %s", name)
}

func (e *serviceEnv) lingerOn() bool {
	if _, err := exec.LookPath("loginctl"); err != nil {
		return false
	}
	name := e.user
	if name == "" {
		name = os.Getenv("USER")
	}
	out, err := e.ctl("loginctl", "show-user", name, "-p", "Linger")
	return err == nil && strings.TrimSpace(out) == "Linger=yes"
}

func (e *serviceEnv) installLaunchd(runArgs []string) error {
	if _, err := exec.LookPath("launchctl"); err != nil {
		return fmt.Errorf("launchctl not found")
	}
	path := e.plistPath()
	for _, d := range []string{filepath.Dir(path), filepath.Dir(e.logPath())} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return err
		}
	}
	if err := writeFileAtomic(path, []byte(renderLaunchdPlist(packaging.LaunchdPlist(), e.home, e.exe, e.logPath(), runArgs)), 0o644); err != nil {
		return err
	}
	e.say("Wrote %s", path)
	// A re-install replaces what is loaded: unload first (nothing loaded is fine).
	_, _ = e.ctl("launchctl", "bootout", e.launchTarget())
	domain := "gui/" + strconv.Itoa(e.uid)
	if out, err := e.ctl("launchctl", "bootstrap", domain, path); err != nil {
		// Older macOS has no bootstrap.
		if out2, err2 := e.ctl("launchctl", "load", "-w", path); err2 != nil {
			return fmt.Errorf("launchctl bootstrap: %v: %s (load -w: %v: %s)", err, out, err2, out2)
		}
	}
	_, _ = e.ctl("launchctl", "kickstart", "-k", e.launchTarget())
	e.say("galopin now starts when you log in and restarts if it stops. Started it.")
	e.say("If a 'galopin run' is still open in a terminal, stop it (Ctrl-C): only one galopin can run per pairing, so the service stops with 'another galopin is already running' until you do.")
	e.say("Log: tail -f %s", e.logPath())
	return nil
}

// noUserBusHint is what to do when systemctl does not reach the user's systemd.
func noUserBusHint(out string) string {
	if strings.Contains(strings.ToLower(out), "failed to connect") {
		return " (over SSH, run: export XDG_RUNTIME_DIR=/run/user/$(id -u) and try again)"
	}
	return ""
}

// unitElsewhere says the user's systemd knows a galopin unit that is not where
// install writes it.
func (e *serviceEnv) unitElsewhere() bool {
	if e.goos != "linux" {
		return false
	}
	_, err := e.ctl("systemctl", "--user", "cat", unitName)
	return err == nil
}

func (e *serviceEnv) restart() error {
	if err := e.guard(); err != nil {
		return err
	}
	path := e.unitPath()
	if e.goos == "darwin" {
		path = e.plistPath()
	}
	if _, err := os.Stat(path); os.IsNotExist(err) && !e.unitElsewhere() {
		return fmt.Errorf("galopin is not installed as a service here (no %s). If you started 'galopin run' yourself, stop it (Ctrl-C) and run it again; if the Cerea app runs it, quit the app and open it again. To run it as a service: galopin service install", path)
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}
	if e.goos == "darwin" {
		if out, err := e.ctl("launchctl", "kickstart", "-k", e.launchTarget()); err != nil {
			// Installed but not loaded: loading it starts it.
			if out2, err2 := e.ctl("launchctl", "bootstrap", "gui/"+strconv.Itoa(e.uid), path); err2 != nil {
				return fmt.Errorf("launchctl kickstart: %v: %s (bootstrap: %v: %s). 'galopin service install' sets it up again; give any flags it had after --", err, out, err2, out2)
			}
		}
		e.say("Restarted galopin. To see that it runs: galopin service status. Log: tail -f %s", e.logPath())
		return nil
	}
	// An environment the user changed in the unit counts from this start.
	_, _ = e.ctl("systemctl", "--user", "daemon-reload")
	if out, err := e.ctl("systemctl", "--user", "restart", unitName); err != nil {
		return fmt.Errorf("systemctl --user restart galopin: %v: %s%s", err, out, noUserBusHint(out))
	}
	e.say("Restarted galopin. To see that it runs: galopin service status. Log: journalctl --user -u galopin -f")
	return nil
}

func (e *serviceEnv) uninstall() error {
	if err := e.guard(); err != nil {
		return err
	}
	if e.goos == "darwin" {
		if _, err := e.ctl("launchctl", "bootout", e.launchTarget()); err != nil {
			_, _ = e.ctl("launchctl", "unload", "-w", e.plistPath())
		}
		return e.removeFile(e.plistPath())
	}
	if _, err := exec.LookPath("systemctl"); err == nil {
		_, _ = e.ctl("systemctl", "--user", "disable", "--now", unitName)
	}
	if err := e.removeFile(e.unitPath()); err != nil {
		return err
	}
	if _, err := exec.LookPath("systemctl"); err == nil {
		_, _ = e.ctl("systemctl", "--user", "daemon-reload")
	}
	return nil
}

func (e *serviceEnv) removeFile(path string) error {
	err := os.Remove(path)
	switch {
	case err == nil:
		e.say("Stopped the service and removed %s. galopin no longer starts by itself; 'galopin run' still works by hand.", path)
	case os.IsNotExist(err):
		e.say("The service was not installed (no %s).", path)
	default:
		return err
	}
	return nil
}

func (e *serviceEnv) status() error {
	if err := e.guard(); err != nil {
		return err
	}
	if e.goos == "darwin" {
		_, statErr := os.Stat(e.plistPath())
		e.say("Installed: %s", yesNo(statErr == nil))
		out, err := e.ctl("launchctl", "print", e.launchTarget())
		e.say("Loaded:    %s", yesNo(err == nil))
		for _, line := range strings.Split(out, "\n") {
			line = strings.TrimSpace(line)
			if strings.HasPrefix(line, "pid = ") || strings.HasPrefix(line, "state = ") {
				e.say("%s", line)
			}
		}
		e.say("Log:       %s", e.logPath())
		return nil
	}
	_, statErr := os.Stat(e.unitPath())
	e.say("Installed: %s", yesNo(statErr == nil))
	if statErr != nil {
		e.say("Install it with: galopin service install")
		return nil
	}
	_, errActive := e.ctl("systemctl", "--user", "is-active", "--quiet", unitName)
	_, errEnabled := e.ctl("systemctl", "--user", "is-enabled", "--quiet", unitName)
	e.say("Running:   %s", yesNo(errActive == nil))
	e.say("Starts at login: %s", yesNo(errEnabled == nil))
	e.say("Keeps running after logout (linger): %s", yesNo(e.lingerOn()))
	e.say("Unit:      %s", e.unitPath())
	e.say("Log:       journalctl --user -u galopin -f")
	if !e.lingerOn() {
		e.lingerHint()
	}
	return nil
}

func yesNo(b bool) string {
	if b {
		return "yes"
	}
	return "no"
}

// systemdWord quotes one word of an ExecStart line: systemd splits on spaces, reads
// double quotes and backslashes, and expands % and $.
func systemdWord(s string) string {
	s = strings.NewReplacer("%", "%%", "$", "$$").Replace(s)
	if s != "" && !strings.ContainsAny(s, " \t\"'\\;") {
		return s
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

// renderSystemdUnit turns the packaged unit into one that runs exe with `run` and runArgs.
func renderSystemdUnit(tmpl, exe string, runArgs []string) string {
	words := []string{systemdWord(exe), "run"}
	for _, a := range runArgs {
		words = append(words, systemdWord(a))
	}
	exeDir := filepath.Dir(exe)
	var out []string
	out = append(out, "# Written by 'galopin service install'; 'galopin service uninstall' removes it.")
	for _, line := range strings.Split(tmpl, "\n") {
		switch {
		case strings.HasPrefix(line, "#") && len(out) == 1:
			continue // the template's manual-install header
		case strings.HasPrefix(line, "ExecStart="):
			line = "ExecStart=" + strings.Join(words, " ")
		case strings.HasPrefix(line, "Environment=PATH="):
			path := strings.TrimPrefix(line, "Environment=PATH=")
			if !containsPathEntry(path, exeDir) {
				path = strings.NewReplacer("%", "%%").Replace(exeDir) + ":" + path
			}
			line = "Environment=PATH=" + path
			if strings.ContainsAny(path, " \t") {
				line = `Environment="PATH=` + path + `"`
			}
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

func containsPathEntry(path, dir string) bool {
	for _, p := range strings.Split(path, ":") {
		if p == dir {
			return true
		}
	}
	return false
}

func xmlEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}

// renderLaunchdPlist turns the packaged plist into one for this user: the binary, its flags, the
// PATH and the log under ~/Library/Logs.
func renderLaunchdPlist(tmpl, home, exe, logPath string, runArgs []string) string {
	// The packaged header comment is manual-install advice; the generated file has its own.
	if i := strings.Index(tmpl, "<plist"); i >= 0 {
		if c := strings.Index(tmpl, "<!--"); c >= 0 && c < i {
			if end := strings.Index(tmpl, "-->"); end >= 0 && end < i {
				tmpl = tmpl[:c] + "<!-- Written by 'galopin service install'; 'galopin service uninstall' removes it. -->\n" + strings.TrimLeft(tmpl[end+3:], "\n")
			}
		}
	}
	prog := "    <string>/Users/USER/.local/bin/galopin</string>\n    <string>run</string>\n"
	var args strings.Builder
	args.WriteString("    <string>" + xmlEscape(exe) + "</string>\n    <string>run</string>\n")
	for _, a := range runArgs {
		args.WriteString("    <string>" + xmlEscape(a) + "</string>\n")
	}
	tmpl = strings.Replace(tmpl, prog, args.String(), 1)
	tmpl = strings.Replace(tmpl, "/Users/USER/Library/Logs/galopin.log", xmlEscape(logPath), -1)
	exeDir := filepath.Dir(exe)
	if !strings.Contains(tmpl, "<string>"+xmlEscape(exeDir)+":") && exeDir != home+"/.local/bin" {
		tmpl = strings.Replace(tmpl, "<key>PATH</key><string>", "<key>PATH</key><string>"+xmlEscape(exeDir)+":", 1)
	}
	return strings.Replace(tmpl, "/Users/USER", xmlEscape(home), -1)
}
