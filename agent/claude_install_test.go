package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"galopin/packaging"
)

func tgz(t *testing.T, headers []tar.Header) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, h := range headers {
		body := "x"
		if h.Typeflag == tar.TypeReg {
			h.Size = int64(len(body))
		}
		if err := tw.WriteHeader(&h); err != nil {
			t.Fatal(err)
		}
		if h.Typeflag == tar.TypeReg {
			_, _ = tw.Write([]byte(body))
		}
	}
	_ = tw.Close()
	_ = gz.Close()
	return buf.Bytes()
}

// claudeRegistry serves one package, and gives the installer a lock of it.
func claudeRegistry(t *testing.T, body []byte, integrity string) (*engineInstaller, string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/@a/b/-/b-1.0.0.tgz" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(body)
	}))
	t.Cleanup(srv.Close)
	if integrity == "" {
		sum := sha512.Sum512(body)
		integrity = "sha512-" + base64.StdEncoding.EncodeToString(sum[:])
	}
	lock, err := json.Marshal([]lockedPackage{{Name: "@a/b", Version: "1.0.0", Path: "node_modules/@a/b", Integrity: integrity}})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	in := newEngineInstaller(dir, io.Discard)
	in.npmBase, in.claude, in.client = srv.URL, lock, srv.Client()
	in.findNode = func(context.Context) string { return "/usr/bin/node" }
	return in, filepath.Join(dir, claudeInstallDirName)
}

func buildDirs(dir string) []string {
	left, _ := filepath.Glob(filepath.Join(dir, engineTmpPrefix+"*"))
	return left
}

func TestClaudeAdapterInstall(t *testing.T) {
	body := tgz(t, []tar.Header{
		{Name: "package/dist/index.js", Typeflag: tar.TypeReg, Mode: 0o755},
		{Name: "package/package.json", Typeflag: tar.TypeReg, Mode: 0o644},
	})
	in, dir := claudeRegistry(t, body, "")
	if err := in.installClaude(context.Background(), dir); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(filepath.Join(dir, "adapter/node_modules/@a/b/dist/index.js"))
	if err != nil || fi.Mode().Perm() != 0o755 {
		t.Fatalf("entry: %v %v", fi, err)
	}
	if !claudeAdapterCurrent(dir, in.claude) || claudeAdapterCurrent(dir, []byte("other")) {
		t.Fatal("the stamp does not name this lock")
	}
	if left := buildDirs(in.dir); len(left) != 0 {
		t.Fatalf("build directories left: %v", left)
	}
}

func TestClaudeAdapterInstallRefuses(t *testing.T) {
	ok := []tar.Header{{Name: "package/a.js", Typeflag: tar.TypeReg, Mode: 0o644}}
	for name, c := range map[string]struct {
		body      []byte
		integrity string
		want      string
	}{
		"wrong hash":    {tgz(t, ok), "sha512-AAAA", "checksum mismatch"},
		"outside":       {tgz(t, []tar.Header{{Name: "package/../../escaped", Typeflag: tar.TypeReg}}), "", "outside the package"},
		"link":          {tgz(t, []tar.Header{{Name: "package/l", Typeflag: tar.TypeSymlink, Linkname: "/etc"}}), "", "not a file"},
		"not a tarball": {[]byte("nope"), "", "could not unpack"},
	} {
		t.Run(name, func(t *testing.T) {
			in, dir := claudeRegistry(t, c.body, c.integrity)
			err := in.installClaude(context.Background(), dir)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want %q", err, c.want)
			}
			if _, err := os.Stat(filepath.Join(dir, "adapter")); !os.IsNotExist(err) {
				t.Fatal("an adapter was left in place")
			}
			if left := buildDirs(in.dir); len(left) != 0 {
				t.Fatalf("build directories left: %v", left)
			}
			if _, err := os.Stat(filepath.Join(in.dir, "escaped")); !os.IsNotExist(err) {
				t.Fatal("a file was written outside")
			}
		})
	}
}

// A failed install keeps the previous adapter, and a killed one's is put back.
func TestClaudeAdapterInstallKeepsThePrevious(t *testing.T) {
	in, dir := claudeRegistry(t, tgz(t, []tar.Header{{Name: "package/a.js", Typeflag: tar.TypeReg}}), "")
	kept := filepath.Join(dir, "adapter", "old")
	if err := os.MkdirAll(kept, 0o755); err != nil {
		t.Fatal(err)
	}
	in.npmBase += "/gone"
	if err := in.installClaude(context.Background(), dir); err == nil || !strings.Contains(err.Error(), "could not download") {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Stat(kept); err != nil {
		t.Fatal("the previous adapter is gone")
	}
	killed := filepath.Join(in.dir, engineTmpPrefix+engineClaude+"-1")
	if err := os.MkdirAll(killed, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "adapter"), filepath.Join(killed, "old-adapter")); err != nil {
		t.Fatal(err)
	}
	in.sweep()
	if _, err := os.Stat(kept); err != nil || len(buildDirs(in.dir)) != 0 {
		t.Fatalf("not put back: %v", err)
	}
}

func TestClaudeNodeWrongHash(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("node")) }))
	defer srv.Close()
	in := newEngineInstaller(t.TempDir(), io.Discard)
	in.nodeBase, in.client = srv.URL, srv.Client()
	in.findNode = func(context.Context) string { return "" }
	err := in.installClaude(context.Background(), filepath.Join(in.dir, claudeInstallDirName))
	if err == nil || !strings.Contains(err.Error(), "checksum mismatch") {
		t.Fatalf("err = %v", err)
	}
}

func TestClaudeAdapterLockPinned(t *testing.T) {
	lock, err := parseAdapterLock(packaging.ClaudeAdapterLock())
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, p := range lock {
		// the optional packages hold a Claude CLI
		for _, os := range []string{"-linux-", "-darwin-", "-win32-"} {
			if strings.HasPrefix(p.Name, "@anthropic-ai/claude-agent-sdk"+os) {
				t.Errorf("%s must not be installed", p.Name)
			}
		}
		if p.Name == "@agentclientprotocol/claude-agent-acp" {
			found = p.Version == packaging.ClaudeAdapterVersion()
		}
	}
	if !found {
		t.Error("the lock is not of the pinned adapter")
	}
	for _, bad := range []string{`[]`, `[{"name":"a","version":"1","path":"node_modules/../../x","integrity":"sha512-a"}]`, `[{"name":"a","version":"1","path":"/x","integrity":"sha512-a"}]`} {
		if _, err := parseAdapterLock([]byte(bad)); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}

// A wait for another install ends with the context, not only with that install.
func TestEngineInstallStopsWaitingWithItsContext(t *testing.T) {
	t.Setenv("GALOPIN_CLAUDE_ACP_BIN", "")
	dir := t.TempDir()
	unlock, err := lockCredsFile(filepath.Join(dir, ".engine-install"))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	done := make(chan error, 1)
	go func() { done <- newEngineInstaller(dir, io.Discard).install(ctx, engineClaude) }()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Errorf("returned %v", err)
		}
		unlock()
	case <-time.After(5 * time.Second):
		t.Error("still waiting after its context ended")
		unlock()
		<-done
	}
}

// The user is told what stopped the install.
func TestClaudeSetupNamesItsCause(t *testing.T) {
	for want, err := range map[string]error{
		"cannot write in its own folder (/opt/g)": fmt.Errorf("creating a build directory beside galopin: %w", &fs.PathError{Op: "mkdir", Path: "/opt/g/x", Err: syscall.EACCES}),
		"cannot write in its own folder":          &fs.PathError{Op: "open", Path: "/opt/g/x", Err: syscall.EROFS},
		"is full":                                 &fs.PathError{Op: "write", Path: "/opt/g/x", Err: syscall.ENOSPC},
		"check this computer's network":           fmt.Errorf("could not download Node: %w", &url.Error{Op: "Get", URL: "https://example.invalid", Err: errors.New("no route")}),
		"shows the error":                         errors.New("sha512 mismatch"),
	} {
		got := claudeSetupDetail(err, "/opt/g")
		if !strings.Contains(got, want) {
			t.Errorf("%v: %q", err, got)
		}
		if !strings.Contains(want, "network") && strings.Contains(got, "network") {
			t.Errorf("%v blamed the network: %q", err, got)
		}
	}
}

// A `node` that takes long to say its version does not hold galopin's start.
func TestClaudeSlowNodeStartsLater(t *testing.T) {
	t.Setenv("GALOPIN_CLAUDE_ACP_BIN", "")
	dir, _, err := claudeInstallPaths()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); err == nil {
		t.Skip("an adapter is installed beside the test")
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	stamp := filepath.Join(dir, "adapter", claudeLockStamp)
	if err := os.MkdirAll(filepath.Dir(stamp), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stamp, []byte(sumOf(packaging.ClaudeAdapterLock())), 0o644); err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "node"), []byte("#!/bin/sh\nexec sleep 60\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	t.Setenv("HOME", t.TempDir())
	was := claudeStartWait
	claudeStartWait = time.Second
	t.Cleanup(func() { claudeStartWait = was })
	began := time.Now()
	if !claudeStartsLater(context.Background()) || time.Since(began) > 20*time.Second {
		t.Errorf("held the start for %s", time.Since(began))
	}
}
