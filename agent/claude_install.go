package main

// Installing what drives Claude Code: the claude-agent-acp adapter, from a lock
// compiled in that names every package with the registry's sha512, and a Node
// where the computer has none it runs on. No npm, no install script, and none of
// the optional packages, which hold a Claude CLI: galopin never installs Claude
// Code, and none of these packages is embedded in galopin.

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"galopin/packaging"
)

const (
	claudeInstallDirName = "galopin-claude"
	claudeLockStamp      = ".galopin-lock-sha256"
	claudeNodeStamp      = ".galopin-version"
	// claudeNodeMajor is the adapter's own floor.
	claudeNodeMajor = 22
)

type lockedPackage struct {
	Name      string `json:"name"`
	Version   string `json:"version"`
	Path      string `json:"path"`
	Integrity string `json:"integrity"`
}

func parseAdapterLock(body []byte) ([]lockedPackage, error) {
	var lock []lockedPackage
	if err := json.Unmarshal(body, &lock); err != nil {
		return nil, fmt.Errorf("the adapter's lock is not readable: %w", err)
	}
	for _, p := range lock {
		if p.Name == "" || p.Version == "" || !strings.HasPrefix(p.Path, "node_modules/") ||
			!filepath.IsLocal(p.Path) || path.Clean(p.Path) != p.Path || !strings.HasPrefix(p.Integrity, "sha512-") {
			return nil, fmt.Errorf("the adapter's lock has a bad entry: %q", p.Path)
		}
	}
	if len(lock) == 0 {
		return nil, errors.New("the adapter's lock is empty")
	}
	return lock, nil
}

func sumOf(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func stampIs(file, want string) bool {
	got, err := os.ReadFile(file)
	return err == nil && strings.TrimSpace(string(got)) == want
}

// claudeAdapterCurrent says dir holds the adapter of this lock.
func claudeAdapterCurrent(dir string, lock []byte) bool {
	return stampIs(filepath.Join(dir, "adapter", claudeLockStamp), sumOf(lock))
}

// claudeNode is the Node the adapter is run with: the computer's own when it is
// new enough, else the one in dir; "" when there is neither.
func claudeNode(ctx context.Context, dir string, system func(context.Context) string) string {
	if n := system(ctx); n != "" {
		return n
	}
	if stampIs(filepath.Join(dir, "node", claudeNodeStamp), packaging.ClaudeNodeVersion()) {
		return filepath.Join(dir, "node", "bin", "node")
	}
	return ""
}

// systemNode is the first node on PATH, or where installers put one, that the
// adapter runs on.
func systemNode(ctx context.Context) string {
	var candidates []string
	if p, err := exec.LookPath("node"); err == nil {
		candidates = append(candidates, p)
	}
	for _, d := range userBinDirs() {
		candidates = append(candidates, filepath.Join(d, "node"))
	}
	for _, p := range candidates {
		v, ok := parseVersion(engineRunVersion(ctx, p, "--version"))
		if ok && v[0] >= claudeNodeMajor {
			if abs, err := filepath.Abs(p); err == nil {
				return abs
			}
		}
	}
	return ""
}

// installClaude puts the adapter, and a Node if needed, in dir. The caller holds
// the install lock.
func (in *engineInstaller) installClaude(ctx context.Context, dir string) error {
	lock, err := parseAdapterLock(in.claude)
	if err != nil {
		return err
	}
	version := packaging.ClaudeAdapterVersion()
	adapter := claudeAdapterCurrent(dir, in.claude)
	node := claudeNode(ctx, dir, in.findNode) != ""
	if adapter && node {
		in.logf("The Claude Code adapter %s is already installed.", version)
		return nil
	}
	tmp, err := os.MkdirTemp(in.dir, engineTmpPrefix+engineClaude+"-")
	if err != nil {
		return fmt.Errorf("creating a build directory beside galopin: %w", err)
	}
	defer func() { _ = removeAllWritable(tmp) }()
	if !node {
		in.logf("Installing Node %s for the Claude Code adapter…", packaging.ClaudeNodeVersion())
		if err := in.installNode(ctx, tmp, dir); err != nil {
			return err
		}
	}
	if !adapter {
		in.logf("Installing the Claude Code adapter %s (%d packages)…", version, len(lock))
		if err := in.installAdapter(ctx, tmp, dir, lock); err != nil {
			return err
		}
	}
	in.logf("Installed the Claude Code adapter %s.", version)
	return nil
}

func (in *engineInstaller) installAdapter(ctx context.Context, tmp, dir string, lock []lockedPackage) error {
	root := filepath.Join(tmp, "adapter")
	for i, p := range lock {
		archive := filepath.Join(tmp, fmt.Sprintf("%d.tgz", i))
		url := fmt.Sprintf("%s/%s/-/%s-%s.tgz", in.npmBase, p.Name, path.Base(p.Name), p.Version)
		sum := sha512.New()
		if err := in.fetch(ctx, url, archive, sum); err != nil {
			return fmt.Errorf("could not download %s %s: %w", p.Name, p.Version, err)
		}
		if got := "sha512-" + base64.StdEncoding.EncodeToString(sum.Sum(nil)); got != p.Integrity {
			return fmt.Errorf("checksum mismatch for %s %s; the adapter was not installed", p.Name, p.Version)
		}
		if err := unpackPackage(archive, filepath.Join(root, filepath.FromSlash(p.Path))); err != nil {
			return fmt.Errorf("could not unpack %s %s: %w", p.Name, p.Version, err)
		}
		if err := os.Remove(archive); err != nil {
			return err
		}
	}
	if err := os.WriteFile(filepath.Join(root, claudeLockStamp), []byte(sumOf(in.claude)+"\n"), 0o644); err != nil {
		return err
	}
	return putInPlace(root, filepath.Join(dir, "adapter"), filepath.Join(tmp, "old-adapter"))
}

// unpackPackage writes an npm tarball's files under dest, without the one folder
// they are all in. Only plain files and folders that stay inside dest are taken.
func unpackPackage(archive, dest string) error {
	return walkTarGz(archive, func(h *tar.Header, r io.Reader) error {
		_, name, ok := strings.Cut(strings.TrimPrefix(h.Name, "./"), "/")
		name = strings.TrimSuffix(name, "/")
		if !ok || name == "" {
			return nil
		}
		if !filepath.IsLocal(filepath.FromSlash(name)) {
			return fmt.Errorf("it names a file outside the package: %q", h.Name)
		}
		file := filepath.Join(dest, filepath.FromSlash(name))
		switch h.Typeflag {
		case tar.TypeDir:
			return os.MkdirAll(file, 0o755)
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
				return err
			}
			mode := os.FileMode(0o644)
			if h.Mode&0o111 != 0 {
				mode = 0o755
			}
			return writeNewFile(file, r, mode)
		}
		return fmt.Errorf("it holds something that is not a file: %q", h.Name)
	})
}

func walkTarGz(archive string, each func(*tar.Header, io.Reader) error) error {
	f, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	tr := tar.NewReader(io.LimitReader(gz, maxEngineArchive))
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := each(h, tr); err != nil {
			return err
		}
	}
}

func writeNewFile(file string, r io.Reader, mode os.FileMode) error {
	out, err := os.OpenFile(file, os.O_CREATE|os.O_WRONLY|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, r); err != nil {
		out.Close()
		return err
	}
	if err := out.Chmod(mode); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// putInPlace renames built to dest, keeping what was there in old until the
// caller removes the build directory.
func putInPlace(built, dest, old string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	if err := os.Rename(dest, old); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("moving the previous install aside: %w", err)
	}
	if err := os.Rename(built, dest); err != nil {
		_ = os.Rename(old, dest)
		return fmt.Errorf("putting the install in place: %w", err)
	}
	return nil
}

// restoreClaude puts back what a killed install had moved aside and not replaced.
func restoreClaude(tmp, dir string) {
	for _, part := range []string{"adapter", "node"} {
		dest := filepath.Join(dir, part)
		if _, err := os.Lstat(dest); errors.Is(err, os.ErrNotExist) {
			_ = os.Rename(filepath.Join(tmp, "old-"+part), dest)
		}
	}
}

func (in *engineInstaller) installNode(ctx context.Context, tmp, dir string) error {
	version := packaging.ClaudeNodeVersion()
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[runtime.GOARCH]
	stem := fmt.Sprintf("node-v%s-%s-%s", version, runtime.GOOS, arch)
	name, want := stem+".tar.gz", ""
	for _, line := range strings.Split(in.nodeSums, "\n") {
		if f := strings.Fields(line); len(f) == 2 && f[1] == name {
			want = f[0]
		}
	}
	if want == "" {
		return fmt.Errorf("galopin has no Node for %s/%s: install Node %d or later on this computer", runtime.GOOS, runtime.GOARCH, claudeNodeMajor)
	}
	archive := filepath.Join(tmp, name)
	got, err := in.download(ctx, in.nodeBase+"/v"+version+"/"+name, archive)
	if err != nil {
		return fmt.Errorf("could not download Node %s: %w", version, err)
	}
	if got != want {
		return fmt.Errorf("checksum mismatch for %s; Node was not installed", name)
	}
	root := filepath.Join(tmp, "node")
	if err := os.MkdirAll(filepath.Join(root, "bin"), 0o755); err != nil {
		return err
	}
	bin := filepath.Join(root, "bin", "node")
	found := false
	err = walkTarGz(archive, func(h *tar.Header, r io.Reader) error {
		if h.Name != stem+"/bin/node" || h.Typeflag != tar.TypeReg {
			return nil
		}
		found = true
		return writeNewFile(bin, r, 0o755)
	})
	if err == nil && !found {
		err = errors.New("it holds no node binary")
	}
	if err != nil {
		return fmt.Errorf("could not unpack %s: %w", name, err)
	}
	if runtime.GOOS == "darwin" {
		_ = exec.CommandContext(ctx, "/usr/bin/xattr", "-d", "com.apple.quarantine", bin).Run()
	}
	run, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	if got := engineRunVersion(run, bin, "--version"); got != "v"+version {
		return fmt.Errorf("the Node %s build does not run on this computer", version)
	}
	if err := os.WriteFile(filepath.Join(root, claudeNodeStamp), []byte(version+"\n"), 0o644); err != nil {
		return err
	}
	return putInPlace(root, filepath.Join(dir, "node"), filepath.Join(tmp, "old-node"))
}
