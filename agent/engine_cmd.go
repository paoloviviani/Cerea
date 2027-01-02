package main

// `galopin engine install goose|vibe`: the pinned engine, put beside this galopin
// binary where engineManifest.command() looks for it, with the guarantees of the
// served install script (src/lib/server/galopinInstall.sh): Vibe from the
// hash-pinned lock, wheels only, through uv; goose from its release archive,
// checked against the recorded sha256. Both come from what is compiled into the
// binary, so the desktop app needs nothing from a server.

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"galopin/packaging"
)

const engineUsage = `galopin engine — the coding engine galopin keeps beside its own binary.

Usage:
  galopin engine install goose|vibe|claude

Installs the goose or Mistral Vibe release this galopin is tested with, in
galopin-goose/ or galopin-vibe/ next to the galopin binary; a goose or Vibe you
installed yourself is left alone. Nothing is downloaded when that release is
already there and runs.

goose is downloaded from its GitHub release and checked against a recorded
sha256. Mistral Vibe needs uv (https://docs.astral.sh/uv/) and is built from a
lock that pins every package by hash, prebuilt wheels only.

For claude only the ACP adapter that drives Claude Code is installed, in
galopin-claude/, from a lock that pins every package by hash, with a Node where
this computer has none the adapter runs on. Claude Code itself is never
installed: users install it and sign in to it themselves.
`

const (
	uvInstallURL = "https://docs.astral.sh/uv/getting-started/installation/"
	// engineTmpPrefix names the private build directories. It must not start with
	// ".galopin-": the desktop app removes such files beside its galopin.
	engineTmpPrefix = ".engine-tmp-"
	// vibeLockStamp records, inside the venv, which lock it was built from.
	vibeLockStamp = ".galopin-lock-sha256"

	engineInstallTimeout = 30 * time.Minute
	// A download that stops sending is given up after downloadIdle: run waits for
	// this install, so a stalled one must not hold the computer offline.
	downloadIdle     = 60 * time.Second
	downloadHeaders  = 60 * time.Second
	maxEngineArchive = 1 << 30
)

func runEngine(args []string) error {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "-help" || args[0] == "--help") {
		fmt.Fprint(os.Stderr, engineUsage)
		return nil
	}
	if len(args) != 2 || args[0] != "install" || manifestEngine(args[1]) == nil {
		fmt.Fprint(os.Stderr, engineUsage)
		return exitError{code: 2, err: errors.New("usage: galopin engine install goose|vibe|claude")}
	}
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("finding galopin's own directory: %w", err)
	}
	in := newEngineInstaller(filepath.Dir(exe), os.Stdout)
	return in.install(context.Background(), args[1])
}

// engineInstaller is one install into dir (the galopin binary's directory); the
// fields are what a test replaces.
type engineInstaller struct {
	dir       string
	out       io.Writer
	gooseBase string // releases download base
	gooseSums string
	vibeLock  []byte
	client    *http.Client
	idle      time.Duration // no byte of a download for this long ends it
	findUv    func() (string, error)
	intelMac  func() bool
	npmBase   string
	claude    []byte // the adapter's lock
	nodeBase  string
	nodeSums  string
	findNode  func(context.Context) string
}

func newEngineInstaller(dir string, out io.Writer) *engineInstaller {
	return &engineInstaller{
		dir: dir, out: out,
		gooseBase: "https://github.com/block/goose/releases/download",
		gooseSums: packaging.GooseSHA256(),
		vibeLock:  packaging.VibeRequirements(),
		client:    downloadClient(),
		idle:      downloadIdle,
		findUv:    findUv,
		intelMac:  intelMac,
		npmBase:   "https://registry.npmjs.org",
		claude:    packaging.ClaudeAdapterLock(),
		nodeBase:  "https://nodejs.org/dist",
		nodeSums:  packaging.ClaudeNodeSHA256(),
		findNode:  systemNode,
	}
}

// Vibe's pinned cryptography has no Intel Mac wheel, and nothing is built here.
const vibeNoIntelMac = "Mistral Vibe can't be installed on Intel Macs: a package it needs has no ready-made build for them, so use opencode or goose on this computer."

// intelMac says this is an Intel Mac. An amd64 galopin under Rosetta is on an Apple
// Silicon one, where uv installs the native build, so it is left to try.
func intelMac() bool {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "amd64" {
		return false
	}
	out, err := exec.Command("/usr/sbin/sysctl", "-n", "sysctl.proc_translated").Output()
	return err != nil || strings.TrimSpace(string(out)) != "1"
}

// downloadClient is the default transport (its proxy settings, its connect and
// TLS handshake timeouts) that also gives up on a server which never answers.
func downloadClient() *http.Client {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.ResponseHeaderTimeout = downloadHeaders
	return &http.Client{Transport: t}
}

func (in *engineInstaller) logf(format string, args ...any) {
	fmt.Fprintf(in.out, format+"\n", args...)
}

func (in *engineInstaller) install(ctx context.Context, id string) error {
	m := manifestEngine(id)
	if m == nil {
		return fmt.Errorf("unknown engine %q: goose, vibe or claude", id)
	}
	if b := os.Getenv(m.Binary.OverrideEnv); b != "" {
		in.logf("%s is set (%s): galopin runs that %s, nothing to install.", m.Binary.OverrideEnv, b, m.DisplayName)
		return nil
	}
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		return fmt.Errorf("installing %s is not supported on %s", m.DisplayName, runtime.GOOS)
	}
	// Said before anything starts; a Vibe already there is left to run.
	if id == "vibe" && in.intelMac() {
		bin := filepath.Join(in.dir, m.Binary.InstallDir, filepath.FromSlash(m.Binary.Path))
		if !in.current(ctx, id, bin, enginePins[m.Pin]()) {
			return errors.New(vibeNoIntelMac)
		}
	}
	// One install at a time: the desktop app's profiles share one directory.
	unlock, err := lockCredsFileContext(ctx, filepath.Join(in.dir, ".engine-install"))
	if err != nil {
		return err
	}
	defer unlock()
	// Caught only from here, so a galopin waiting for the lock can still be stopped.
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, engineInstallTimeout)
	defer cancel()
	in.sweep()

	version := enginePins[m.Pin]()
	bin := filepath.Join(in.dir, m.Binary.InstallDir, filepath.FromSlash(m.Binary.Path))
	if id == engineClaude {
		return in.installClaude(ctx, filepath.Join(in.dir, m.Binary.InstallDir))
	}
	if in.current(ctx, id, bin, version) {
		in.logf("%s %s is already installed.", m.DisplayName, version)
		return nil
	}
	tmp, err := os.MkdirTemp(in.dir, engineTmpPrefix+id+"-")
	if err != nil {
		return fmt.Errorf("creating a build directory beside galopin: %w", err)
	}
	defer func() { _ = removeAllWritable(tmp) }()
	in.logf("Installing %s %s (this can take a few minutes)…", m.DisplayName, version)
	switch id {
	case "goose":
		err = in.installGoose(ctx, tmp, bin, version)
	case "vibe":
		err = in.installVibe(ctx, tmp, filepath.Join(in.dir, m.Binary.InstallDir, "venv"), version)
	default:
		err = fmt.Errorf("galopin does not know how to install %s", m.DisplayName)
	}
	if err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("installing %s was interrupted (%v)", m.DisplayName, ctx.Err())
		}
		return err
	}
	in.logf("Installed %s %s.", m.DisplayName, version)
	return nil
}

// sweep removes the build directories of an install that was killed, and puts
// back a Vibe environment it had moved aside and not replaced.
func (in *engineInstaller) sweep() {
	left, _ := filepath.Glob(filepath.Join(globEscape(in.dir), engineTmpPrefix+"*"))
	venv := filepath.Join(in.dir, vibeInstallDirName, "venv")
	for _, d := range left {
		if strings.HasPrefix(filepath.Base(d), engineTmpPrefix+engineClaude+"-") {
			restoreClaude(d, filepath.Join(in.dir, claudeInstallDirName))
		}
		if strings.HasPrefix(filepath.Base(d), engineTmpPrefix+"vibe-") {
			if _, err := os.Lstat(venv); errors.Is(err, os.ErrNotExist) {
				_ = os.Rename(filepath.Join(d, "old"), venv)
			}
		}
		_ = removeAllWritable(d)
	}
}

func globEscape(p string) string {
	return strings.NewReplacer(`\`, `\\`, `*`, `\*`, `?`, `\?`, `[`, `\[`).Replace(p)
}

// current is true when the pinned release is at bin and runs.
func (in *engineInstaller) current(ctx context.Context, id, bin, version string) bool {
	if id == "vibe" {
		// a lock that moved under the same version is installed again
		venv := filepath.Dir(filepath.Dir(bin))
		if got, err := os.ReadFile(filepath.Join(venv, vibeLockStamp)); err == nil && strings.TrimSpace(string(got)) != in.lockSum() {
			return false
		}
		return engineRunVersion(ctx, bin, vibeVersionArgs...) == version
	}
	return engineRunVersion(ctx, bin, "--version") == version
}

// vibeVersionArgs asks a venv's python which Vibe it holds. -I: a vibe/ folder
// in the current directory is not imported instead (it also ignores PYTHON*
// variables, hence -B for no bytecode).
var vibeVersionArgs = []string{"-I", "-B", "-c", "import vibe; print(vibe.__version__)"}

// engineRunVersion is the last word bin prints, "" when it does not run.
func engineRunVersion(ctx context.Context, bin string, args ...string) string {
	// generous: a first run of a new binary is scanned by macOS
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = append(os.Environ(), "PYTHONDONTWRITEBYTECODE=1")
	cmd.WaitDelay = 5 * time.Second
	out, err := cmd.Output()
	f := strings.Fields(packaging.Plain(out))
	if err != nil || len(f) == 0 {
		return ""
	}
	return f[len(f)-1]
}

func (in *engineInstaller) lockSum() string {
	sum := sha256.Sum256(in.vibeLock)
	return hex.EncodeToString(sum[:])
}

// findUv looks on PATH and then where uv's installer, cargo and Homebrew put it:
// an app started from the Dock has a PATH with none of them.
func findUv() (string, error) {
	if p, err := exec.LookPath("uv"); err == nil {
		return p, nil
	}
	var dirs []string
	if home, err := os.UserHomeDir(); err == nil {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"), filepath.Join(home, ".cargo", "bin"))
	}
	for _, d := range append(dirs, "/opt/homebrew/bin", "/usr/local/bin") {
		p := filepath.Join(d, "uv")
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			return p, nil
		}
	}
	return "", fmt.Errorf("Mistral Vibe needs uv, which was not found: install it (%s), then try again", uvInstallURL)
}

// uv runs one uv command without the user's configuration files; its failure
// carries what uv said, on one line.
func (in *engineInstaller) uv(ctx context.Context, bin string, args ...string) error {
	cmd := exec.CommandContext(ctx, bin, append([]string{"--no-config"}, args...)...)
	cmd.WaitDelay = 5 * time.Second
	out, err := cmd.CombinedOutput()
	if err == nil {
		return nil
	}
	if said := strings.Join(strings.Fields(string(out)), " "); said != "" {
		if len(said) > 600 {
			said = "…" + said[len(said)-600:]
		}
		return errors.New(said)
	}
	return err
}

func (in *engineInstaller) installVibe(ctx context.Context, tmp, dest, version string) error {
	uv, err := in.findUv()
	if err != nil {
		return err
	}
	req := filepath.Join(tmp, "vibe-requirements.txt")
	if err := os.WriteFile(req, in.vibeLock, 0o600); err != nil {
		return err
	}
	venv := filepath.Join(tmp, "venv")
	// --relocatable: the venv is built here and moved; galopin runs it through its
	// python, so a uv too old for the flag falls back to a plain venv.
	if err := in.uv(ctx, uv, "venv", "--quiet", "--relocatable", "--python", ">=3.12,<3.14", venv); err != nil {
		_ = removeAllWritable(venv)
		if err := in.uv(ctx, uv, "venv", "--quiet", "--python", ">=3.12,<3.14", venv); err != nil {
			return fmt.Errorf("could not create a Python 3.12 or 3.13 environment for Mistral Vibe: %w", err)
		}
	}
	python := filepath.Join(venv, "bin", "python")
	if err := in.uv(ctx, uv, "pip", "install", "--quiet", "--python", python,
		"--require-hashes", "--no-deps", "--only-binary", ":all:", "-r", req); err != nil {
		return fmt.Errorf("could not install Mistral Vibe %s: %w", version, err)
	}
	if got := engineRunVersion(ctx, python, vibeVersionArgs...); got != version {
		return fmt.Errorf("the Mistral Vibe %s install does not run on this computer", version)
	}
	if err := os.WriteFile(filepath.Join(venv, vibeLockStamp), []byte(in.lockSum()+"\n"), 0o600); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	old := filepath.Join(tmp, "old")
	if err := os.Rename(dest, old); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("moving the previous Mistral Vibe aside: %w", err)
	}
	if err := os.Rename(venv, dest); err != nil {
		_ = os.Rename(old, dest)
		return fmt.Errorf("putting Mistral Vibe in place: %w", err)
	}
	return nil
}

func (in *engineInstaller) installGoose(ctx context.Context, tmp, dest, version string) error {
	arch := map[string]string{"amd64": "x86_64", "arm64": "aarch64"}[runtime.GOARCH]
	platform := map[string]string{"linux": "unknown-linux-gnu", "darwin": "apple-darwin"}[runtime.GOOS]
	if arch == "" || platform == "" {
		return fmt.Errorf("goose publishes no build for %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	name := "goose-" + arch + "-" + platform + ".tar.gz"
	want := ""
	for _, line := range strings.Split(in.gooseSums, "\n") {
		if f := strings.Fields(line); len(f) == 2 && f[1] == name {
			want = f[0]
		}
	}
	if want == "" {
		return fmt.Errorf("no recorded checksum for %s", name)
	}
	archive := filepath.Join(tmp, name)
	got, err := in.download(ctx, in.gooseBase+"/v"+version+"/"+name, archive)
	if err != nil {
		return fmt.Errorf("could not download goose %s: %w", version, err)
	}
	if got != want {
		return fmt.Errorf("checksum mismatch for %s (expected %s, got %s); goose not installed", name, want, got)
	}
	bin := filepath.Join(tmp, "goose")
	if err := extractFromTarGz(archive, "goose", bin); err != nil {
		return fmt.Errorf("could not unpack %s: %w", name, err)
	}
	if runtime.GOOS == "darwin" {
		_ = exec.CommandContext(ctx, "/usr/bin/xattr", "-d", "com.apple.quarantine", bin).Run()
	}
	if got := engineRunVersion(ctx, bin, "--version"); got != version {
		return fmt.Errorf("the goose %s build does not run on this computer", version)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	// a rename over the old file: the previous goose is there until the new one is
	return os.Rename(bin, dest)
}

// download writes url to file and returns the sha256 of what it wrote.
func (in *engineInstaller) download(ctx context.Context, url, file string) (string, error) {
	sum := sha256.New()
	if err := in.fetch(ctx, url, file, sum); err != nil {
		return "", err
	}
	return hex.EncodeToString(sum.Sum(nil)), nil
}

// fetch writes url to file, and to sum.
func (in *engineInstaller) fetch(ctx context.Context, url, file string, sum io.Writer) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	res, err := in.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: %s", url, res.Status)
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	stalled := fmt.Errorf("the download stalled: nothing arrived for %s", in.idle)
	idle := time.AfterFunc(in.idle, func() { cancel(stalled) })
	defer idle.Stop()
	body := readerFunc(func(p []byte) (int, error) {
		n, err := res.Body.Read(p)
		if n > 0 {
			idle.Reset(in.idle)
		}
		return n, err
	})
	if _, err := io.Copy(io.MultiWriter(f, sum), io.LimitReader(body, maxEngineArchive)); err != nil {
		if errors.Is(context.Cause(ctx), stalled) {
			return stalled
		}
		return err
	}
	return f.Close()
}

type readerFunc func([]byte) (int, error)

func (r readerFunc) Read(p []byte) (int, error) { return r(p) }

// extractFromTarGz writes the regular file called name (at any depth) to dest, executable.
func extractFromTarGz(archive, name, dest string) error {
	f, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return fmt.Errorf("it holds no %s binary", name)
		}
		if err != nil {
			return err
		}
		if h.Typeflag != tar.TypeReg || path.Base(h.Name) != name {
			continue
		}
		out, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o755)
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, io.LimitReader(tr, maxEngineArchive)); err != nil {
			out.Close()
			return err
		}
		if err := out.Chmod(0o755); err != nil {
			out.Close()
			return err
		}
		return out.Close()
	}
}
