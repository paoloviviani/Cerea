package main

// Where Vibe's own Mistral sign-in is, for a computer that keeps Vibe's own providers: the
// own models are offered only with one, and nothing here reads a secret of the system
// keyring to find out.
//
// It is in the system keyring. A Linux computer without one (a server) keeps it in the
// files the user's own Vibe uses there, ~/.vibe/oidc_tokens.json or ~/.vibe/.env, mode 600.
// galopin's Vibes have a VIBE_HOME of their own, so a module pointed to by Python's keyring
// setting (engines/vibe/galopin_vibe_file_keyring.py) sends them to those files: one sign-in
// for all, as with a keyring, and an API key that never enters the environment Vibe hands to
// its commands.
// Those commands run as the user and can read the files (ADR 0158).

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	vibeKeyringModule  = "galopin_vibe_file_keyring"
	vibeOIDCService    = "ai.mistral.vibe.oidc"
	vibeOIDCUser       = "cli-oidc:v1:tokens"
	vibeProbeTimeout   = 20 * time.Second
	vibeSignInFilesDoc = "~/.vibe (files only you can open)"
)

// The accounts Vibe looks for: its account sign-in, then its API key (an older service
// name last).
var vibeSignInSlots = [][2]string{{vibeOIDCService, vibeOIDCUser}, {"ai.mistral.vibe", vibeMistralKeyVar}, {"vibe", vibeMistralKeyVar}}

// vibeSignIn is what was found.
type vibeSignIn struct {
	ok    bool   // there is a sign-in Vibe can use
	files bool   // it is kept in ~/.vibe: this computer has no usable keyring
	why   string // why there is none, when it is not just missing
}

// where names the place of the sign-in in a message.
func (s vibeSignIn) where() string {
	if s.files {
		return vibeSignInFilesDoc
	}
	return "this computer's system keyring"
}

// missing says why the own Mistral models are not listed and what to do.
func (s vibeSignIn) missing() string {
	if s.why != "" {
		return "your own Mistral models are not listed: " + s.why
	}
	return "your own Mistral models are not listed: there is no Mistral sign-in in " + s.where() + ". Sign in with 'galopin launch vibe -- --setup', then restart galopin"
}

// env is what a Vibe that galopin starts with this home needs to find the sign-in.
func (s vibeSignIn) env(home string, base []string) ([]string, error) {
	if !s.files {
		return base, nil
	}
	dir := filepath.Join(home, "keyring")
	body, err := engineFS.ReadFile("engines/vibe/" + vibeKeyringModule + ".py")
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := writeFileAtomic(filepath.Join(dir, vibeKeyringModule+".py"), body, 0o600); err != nil {
		return nil, fmt.Errorf("writing Vibe's sign-in store: %w", err)
	}
	path := dir
	out := make([]string, 0, len(base)+2)
	for _, kv := range base {
		name, val, _ := strings.Cut(kv, "=")
		if name == "PYTHONPATH" && val != "" {
			path = dir + string(os.PathListSeparator) + val
		}
		if name != "PYTHONPATH" && name != "PYTHON_KEYRING_BACKEND" {
			out = append(out, kv)
		}
	}
	return append(out, "PYTHONPATH="+path, "PYTHON_KEYRING_BACKEND="+vibeKeyringModule+".Keyring"), nil
}

// findVibeSignIn looks for the sign-in. python is one that has Vibe's packages (Linux only;
// see vibePython), env the environment Vibe will have. A variable so tests never reach a
// developer's keyring.
var findVibeSignIn = lookForVibeSignIn

func lookForVibeSignIn(python string, env []string) vibeSignIn {
	if runtime.GOOS == "darwin" {
		return macVibeSignIn(runSecurity)
	}
	state, err := probeVibeKeyring(python, env)
	if err != nil {
		return vibeSignIn{why: "galopin could not check this computer's keyring for a Mistral sign-in (" + err.Error() + ")"}
	}
	home, _ := os.UserHomeDir()
	return linuxVibeSignIn(state, envHasDisplay(env), home)
}

// linuxVibeSignIn turns the probe's word into the answer. On a computer with no screen a
// locked keyring stays locked, and Vibe itself falls back to files there; but a sign-in
// inside the locked keyring is never answered with one in a file: at boot, a desktop
// has no screen yet and its keyring is still locked.
func linuxVibeSignIn(state string, display bool, home string) vibeSignIn {
	switch {
	case state == "yes":
		return vibeSignIn{ok: true}
	case state == "no":
		return vibeSignIn{}
	case state == "absent", state == "locked" && !display:
		return vibeSignIn{ok: vibeSignInFile(home), files: true}
	case state == "locked", state == "locked-item":
		return vibeSignIn{why: "this computer's system keyring is locked. Unlock it, then restart galopin"}
	}
	return vibeSignIn{why: "galopin cannot check this kind of keyring for a Mistral sign-in"}
}

func envHasDisplay(env []string) bool {
	for _, kv := range env {
		if name, val, _ := strings.Cut(kv, "="); (name == "DISPLAY" || name == "WAYLAND_DISPLAY") && val != "" {
			return true
		}
	}
	return false
}

// vibeSignInFile: whether the user's own Vibe home holds an account sign-in (the file exists
// only while there is one) or an API key. Of .env only the name of the variable matters.
func vibeSignInFile(home string) bool {
	if home == "" {
		return false
	}
	if fi, err := os.Lstat(filepath.Join(home, ".vibe", "oidc_tokens.json")); err == nil && fi.Mode().IsRegular() {
		return true
	}
	path := filepath.Join(home, ".vibe", ".env")
	if fi, err := os.Lstat(path); err != nil || !fi.Mode().IsRegular() {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	for sc := bufio.NewScanner(f); sc.Scan(); {
		name, val, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(sc.Text()), "export "), "=")
		if ok && strings.TrimSpace(name) == vibeMistralKeyVar {
			return strings.Trim(strings.TrimSpace(val), `'"`) != ""
		}
	}
	return false
}

func probeVibeKeyring(python string, env []string) (string, error) {
	if python == "" {
		return "", errors.New("Vibe is not installed")
	}
	body, err := engineFS.ReadFile("engines/vibe/probe_sign_in.py")
	if err != nil {
		return "", err
	}
	args := []string{"-I", "-c", string(body)}
	for _, s := range vibeSignInSlots {
		args = append(args, s[0]+"="+s[1])
	}
	ctx, cancel := context.WithTimeout(context.Background(), vibeProbeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, python, args...)
	cmd.Env = env
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return "", errors.New("it did not answer")
	}
	if err != nil {
		return "", errors.New("the check failed")
	}
	return strings.TrimSpace(string(out)), nil
}

// macVibeSignIn asks the Keychain whether an item exists. Without -w or -g, security prints
// the item's attributes and never its secret, and asks for no permission.
func macVibeSignIn(find func(service, user string) (int, error)) vibeSignIn {
	const notFound = 44
	for _, s := range vibeSignInSlots {
		code, err := find(s[0], s[1])
		if err != nil || code != 0 && code != notFound {
			return vibeSignIn{why: "galopin could not check this Mac's Keychain for a Mistral sign-in"}
		}
		if code == 0 {
			return vibeSignIn{ok: true}
		}
	}
	return vibeSignIn{}
}

func runSecurity(service, user string) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), vibeProbeTimeout)
	defer cancel()
	err := exec.CommandContext(ctx, "/usr/bin/security", "find-generic-password", "-s", service, "-a", user).Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) && ctx.Err() == nil {
		return exit.ExitCode(), nil
	}
	return 0, err
}

// vibePython is the interpreter beside a Vibe executable (its links resolved: `uv tool`
// links ~/.local/bin/vibe into the environment), else that of galopin's own copy.
func vibePython(bin string) string {
	if real, err := filepath.EvalSymlinks(bin); err == nil {
		// the environment's python is itself a link, so look beside both
		for _, dir := range []string{filepath.Dir(bin), filepath.Dir(real)} {
			if p := filepath.Join(dir, "python"); isVenvPython(p) {
				return p
			}
		}
	}
	if exe, err := os.Executable(); err == nil {
		if t, ok := ownVibeLaunch(filepath.Dir(exe)); ok {
			return t.py
		}
	}
	return ""
}

// isVenvPython: a python of a virtual environment, not one that shares /usr/bin with vibe.
func isVenvPython(p string) bool {
	if fi, err := os.Stat(p); err != nil || fi.IsDir() {
		return false
	}
	_, err := os.Stat(filepath.Join(filepath.Dir(filepath.Dir(p)), "pyvenv.cfg"))
	return err == nil
}

// sessionVibeSignIn is the sign-in the supervised Vibe with this home would find.
func sessionVibeSignIn(home string) vibeSignIn {
	return findVibeSignIn(vibePython(vibeBin()), vibeEnv(home, os.Environ()))
}
