package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"galopin/packaging"
)

func shScript(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

// installRig is an installer into a directory with a space, as on macOS
// ("Application Support"), with a fake uv and a local release server.
func installRig(t *testing.T) (*engineInstaller, *bytes.Buffer, string) {
	t.Helper()
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("unix only")
	}
	t.Setenv("GALOPIN_VIBE_BIN", "")
	t.Setenv("GALOPIN_GOOSE_BIN", "")
	root := filepath.Join(t.TempDir(), "Application Support")
	dir := filepath.Join(root, "bin")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	out := &bytes.Buffer{}
	return newEngineInstaller(dir, out), out, root
}

// fakeUv builds a "venv" whose python prints the version in <root>/version, and
// logs every call to <root>/uv.log. `pip` fails when <root>/fail exists.
func fakeUv(t *testing.T, in *engineInstaller, root string) string {
	t.Helper()
	uv := filepath.Join(root, "tools", "uv")
	q := "'" + root + "'"
	// "venv" makes a python that prints the version kept beside it, so it still works once moved
	shScript(t, uv, `echo "$@" >> `+q+`/uv.log
for last; do :; done
case "$2" in
venv) mkdir -p "$last/bin"; cp `+q+`/version "$last/.version"
  printf '#!/bin/sh\ncat "$(dirname "$0")/../.version"\n' > "$last/bin/python"; chmod 755 "$last/bin/python" ;;
pip) if [ -f `+q+`/fail ]; then echo "error: No solution found" >&2; echo "  offline" >&2; exit 1; fi ;;
esac`)
	in.findUv = func() (string, error) { return uv, nil }
	setVersion(t, root, packaging.VibeVersion())
	return uv
}

func setVersion(t *testing.T, root, v string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, "version"), []byte(v+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readLog(root string) string {
	b, _ := os.ReadFile(filepath.Join(root, "uv.log"))
	return string(b)
}

func noLeftovers(t *testing.T, dir string) {
	t.Helper()
	ents, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), engineTmpPrefix) {
			t.Errorf("left behind: %s", e.Name())
		}
	}
}

func TestEngineInstallVibe(t *testing.T) {
	in, out, root := installRig(t)
	fakeUv(t, in, root)
	if err := in.install(context.Background(), "vibe"); err != nil {
		t.Fatal(err)
	}
	py := filepath.Join(in.dir, "galopin-vibe", "venv", "bin", "python")
	if got := engineRunVersion(context.Background(), py); got != packaging.VibeVersion() {
		t.Fatalf("installed python says %q", got)
	}
	log := readLog(root)
	for _, want := range []string{"--no-config venv", "--relocatable", ">=3.12,<3.14",
		"--require-hashes --no-deps --only-binary :all:"} {
		if !strings.Contains(log, want) {
			t.Errorf("uv was not asked %q:\n%s", want, log)
		}
	}
	noLeftovers(t, in.dir)

	// again: nothing runs
	out.Reset()
	if err := in.install(context.Background(), "vibe"); err != nil {
		t.Fatal(err)
	}
	if readLog(root) != log || !strings.Contains(out.String(), "already installed") {
		t.Errorf("not a no-op: %q", out.String())
	}

	// the lock moved under the same version: installed again
	in.vibeLock = append(in.vibeLock, []byte("\n# moved\n")...)
	if err := in.install(context.Background(), "vibe"); err != nil {
		t.Fatal(err)
	}
	if readLog(root) == log {
		t.Error("a changed lock did not reinstall")
	}
}

func TestEngineInstallVibeFailureKeepsTheOldCopy(t *testing.T) {
	in, _, root := installRig(t)
	fakeUv(t, in, root)
	venv := filepath.Join(in.dir, "galopin-vibe", "venv")
	shScript(t, filepath.Join(venv, "bin", "python"), "echo 0.0.1")
	if err := os.WriteFile(filepath.Join(root, "fail"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	err := in.install(context.Background(), "vibe")
	if err == nil || !strings.Contains(err.Error(), "No solution found offline") || strings.Contains(err.Error(), "\n") {
		t.Fatalf("want uv's reason on one line, got %v", err)
	}
	if got := engineRunVersion(context.Background(), filepath.Join(venv, "bin", "python")); got != "0.0.1" {
		t.Errorf("the old copy now says %q", got)
	}
	noLeftovers(t, in.dir)
}

func TestEngineInstallRestoresACopyAKilledInstallMovedAside(t *testing.T) {
	in, _, root := installRig(t)
	fakeUv(t, in, root)
	old := filepath.Join(in.dir, engineTmpPrefix+"vibe-123", "old")
	shScript(t, filepath.Join(old, "bin", "python"), "echo "+packaging.VibeVersion())
	if err := os.MkdirAll(filepath.Join(in.dir, "galopin-vibe"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := in.install(context.Background(), "vibe"); err != nil {
		t.Fatal(err)
	}
	if readLog(root) != "" {
		t.Error("reinstalled instead of restoring")
	}
	noLeftovers(t, in.dir)
}

func TestEngineInstallVibeWithoutUv(t *testing.T) {
	in, _, _ := installRig(t)
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	for _, p := range []string{"/opt/homebrew/bin/uv", "/usr/local/bin/uv"} {
		if _, err := os.Stat(p); err == nil {
			t.Skipf("%s exists", p)
		}
	}
	err := in.install(context.Background(), "vibe")
	if err == nil || !strings.Contains(err.Error(), "needs uv") || !strings.Contains(err.Error(), uvInstallURL) {
		t.Fatalf("got %v", err)
	}
	if _, err := os.Stat(filepath.Join(in.dir, "galopin-vibe")); !os.IsNotExist(err) {
		t.Error("something was written")
	}
	noLeftovers(t, in.dir)
}

func TestFindUvOutsidePath(t *testing.T) {
	home := filepath.Join(t.TempDir(), "a home")
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", home)
	shScript(t, filepath.Join(home, ".cargo", "bin", "uv"), "exit 0")
	got, err := findUv()
	if err != nil || got != filepath.Join(home, ".cargo", "bin", "uv") {
		t.Fatalf("got %q, %v", got, err)
	}
}

func gooseArchive(t *testing.T, script string) []byte {
	t.Helper()
	var b bytes.Buffer
	gz := gzip.NewWriter(&b)
	tw := tar.NewWriter(gz)
	body := []byte("#!/bin/sh\n" + script + "\n")
	if err := tw.WriteHeader(&tar.Header{Name: "./goose", Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	_, _ = tw.Write(body)
	_ = tw.Close()
	_ = gz.Close()
	return b.Bytes()
}

// serveGoose serves archive for any release file and records it under every name in sums.
func serveGoose(t *testing.T, in *engineInstaller, archive []byte, sum string) *int {
	t.Helper()
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		if !strings.HasPrefix(r.URL.Path, "/v"+packaging.GooseVersion()+"/goose-") {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(archive)
	}))
	t.Cleanup(srv.Close)
	if sum == "" {
		s := sha256.Sum256(archive)
		sum = hex.EncodeToString(s[:])
	}
	var sums []string
	for _, line := range strings.Split(strings.TrimSpace(packaging.GooseSHA256()), "\n") {
		sums = append(sums, sum+"  "+strings.Fields(line)[1])
	}
	in.gooseBase, in.gooseSums, in.client = srv.URL, strings.Join(sums, "\n"), srv.Client()
	return &hits
}

func TestEngineInstallGoose(t *testing.T) {
	in, _, _ := installRig(t)
	hits := serveGoose(t, in, gooseArchive(t, "echo goose "+packaging.GooseVersion()), "")
	for range 2 {
		if err := in.install(context.Background(), "goose"); err != nil {
			t.Fatal(err)
		}
	}
	if *hits != 1 {
		t.Errorf("downloaded %d times, want 1", *hits)
	}
	if got := engineRunVersion(context.Background(), filepath.Join(in.dir, "galopin-goose", "goose")); got != packaging.GooseVersion() {
		t.Errorf("installed goose says %q", got)
	}
	noLeftovers(t, in.dir)
}

func TestEngineInstallGooseFailuresKeepTheOldCopy(t *testing.T) {
	for name, tc := range map[string]struct{ script, sum, want string }{
		"checksum":     {"echo goose " + packaging.GooseVersion(), strings.Repeat("0", 64), "checksum mismatch"},
		"does not run": {"exit 1", "", "does not run"},
	} {
		t.Run(name, func(t *testing.T) {
			in, _, _ := installRig(t)
			serveGoose(t, in, gooseArchive(t, tc.script), tc.sum)
			old := filepath.Join(in.dir, "galopin-goose", "goose")
			shScript(t, old, "echo 0.0.1")
			err := in.install(context.Background(), "goose")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v", err)
			}
			if got := engineRunVersion(context.Background(), old); got != "0.0.1" {
				t.Errorf("the old copy now says %q", got)
			}
			noLeftovers(t, in.dir)
		})
	}
}

func TestLaunchFindsToolsOutsideAShortPath(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", t.TempDir())
	t.Setenv(launchDepthEnv, "")
	shScript(t, filepath.Join(home, ".claude", "local", "claude"), "exit 0")
	// not enrolled: launch stops there, after it has set up PATH
	if err := runLaunch([]string{"claude", "--creds", filepath.Join(home, "none.json")}); err == nil {
		t.Fatal("launch without a pairing succeeded")
	}
	got, err := resolveToolBin("", "claude")
	if err != nil {
		t.Fatal(err)
	}
	// a claude in an earlier of these directories wins, as it would on a real PATH
	if got != filepath.Join(home, ".claude", "local", "claude") && !strings.HasPrefix(got, "/usr/local/") && !strings.HasPrefix(got, "/opt/") {
		t.Fatalf("got %q", got)
	}
}

// A vibe/ folder where galopin happens to run is not the installed Vibe.
func TestVibeVersionIsAskedInIsolation(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("no python3")
	}
	cwd := t.TempDir()
	if err := os.Mkdir(filepath.Join(cwd, "vibe"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cwd, "vibe", "__init__.py"), []byte("__version__ = 'planted'\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Chdir(cwd)
	if got := engineRunVersion(context.Background(), py, vibeVersionArgs...); got == "planted" {
		t.Fatal("the folder in the current directory was imported")
	}
}

func TestEngineDownloadGivesUpOnAStall(t *testing.T) {
	in, _, _ := installRig(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("some"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	t.Cleanup(srv.Close)
	in.gooseBase, in.client, in.idle = srv.URL, srv.Client(), 200*time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	err := in.install(ctx, "goose")
	if err == nil || !strings.Contains(err.Error(), "stalled") {
		t.Fatalf("got %v", err)
	}
	noLeftovers(t, in.dir)
}

func TestEngineDownloadClient(t *testing.T) {
	tr, ok := newEngineInstaller(t.TempDir(), nil).client.Transport.(*http.Transport)
	if !ok || tr.Proxy == nil || tr.DialContext == nil || tr.TLSHandshakeTimeout == 0 || tr.ResponseHeaderTimeout == 0 {
		t.Fatalf("transport %+v: want the proxy and the connect, handshake and header timeouts", tr)
	}
}
