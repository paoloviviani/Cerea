package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"galopin/internal/policy"
)

func TestClaudeVersionRules(t *testing.T) {
	tested := testedVersion(engineClaude)
	for have, want := range map[string]struct {
		ok     bool
		detail string
	}{
		claudeCodeMinimum: {true, ""},
		tested:            {true, ""},
		"2.1.326":         {false, "2.1.327 or later is needed"},
		"2.0.999":         {false, "or later is needed"},
		"9.0.0":           {true, "newer than"},
		"":                {false, "did not say"},
	} {
		ok, detail := judgeVersion(engineClaude, have, tested)
		if ok != want.ok || !strings.Contains(detail, want.detail) || want.detail == "" && detail != "" {
			t.Errorf("%q: %v %q", have, ok, detail)
		}
	}
}

// fakeClaude puts a `claude` that says version on PATH, as the user's.
func fakeClaude(t *testing.T, version string) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("PATH", filepath.Join(home, "bin")+":/usr/bin:/bin")
	was := userBinDirs
	userBinDirs = func() []string { return nil }
	t.Cleanup(func() { userBinDirs = was })
	bin := filepath.Join(home, "bin", "claude")
	shScript(t, bin, `echo "`+version+` (Claude Code)"`)
	return bin
}

func TestClaudeFoundAndTooOld(t *testing.T) {
	bin := fakeClaude(t, "2.1.300")
	f, ok := findAgent(engineClaude)
	if !ok || !f.own || len(f.cmd) != 1 || f.cmd[0] != bin {
		t.Fatalf("found %+v %v", f, ok)
	}
	if installedEngine() != engineOpencode {
		t.Error("Claude Code is never a pairing's engine")
	}
	started := false
	s := &agentStarter{credsPath: filepath.Join(t.TempDir(), "c.json"), paired: engineOpencode,
		configured: func(context.Context, agentFound) (runningBackend, error) { started = true; return nil, nil }}
	_, version, detail, err := s.start(context.Background(), f)
	if err == nil || started || version != "2.1.300" || !strings.Contains(detail, "2.1.327 or later") {
		t.Fatalf("%q %q %v", version, detail, err)
	}
}

// A shim 'galopin setup' wrote is not the user's Claude Code.
func TestClaudeSetupShimIsNotFound(t *testing.T) {
	bin := fakeClaude(t, "2.1.358")
	shScript(t, bin, setupMarker+" claude\necho '2.1.358 (Claude Code)'")
	if f, ok := findAgent(engineClaude); ok {
		t.Fatalf("found %+v", f)
	}
}

func TestClaudeFailedInstallSaysWhatToDo(t *testing.T) {
	t.Setenv("GALOPIN_CLAUDE_ACP_BIN", "")
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	dir := t.TempDir()
	was := claudeInstaller
	claudeInstaller = func(string, io.Writer) *engineInstaller {
		in := newEngineInstaller(dir, io.Discard)
		in.npmBase, in.nodeBase, in.client = srv.URL, srv.URL, srv.Client()
		return in
	}
	defer func() { claudeInstaller = was }()
	f := agentFound{engine: engineClaude, cmd: []string{fakeClaude(t, "2.1.358")}, own: true, userSetup: true}
	s := &agentStarter{credsPath: filepath.Join(t.TempDir(), "c.json"), paired: engineOpencode, pol: policy.Default()}
	_, _, detail, err := s.start(context.Background(), f)
	if err == nil || !strings.Contains(detail, "galopin engine install claude") {
		t.Fatalf("%q %v", detail, err)
	}
}

func TestClaudeOpenElsewhere(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", dir)
	write := func(pid int, session, start string) {
		t.Helper()
		p := filepath.Join(dir, "sessions", strconv.Itoa(pid)+".json")
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		body := `{"pid":` + strconv.Itoa(pid) + `,"sessionId":"` + session + `","procStart":"` + start + `"}`
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// one of galopin's own, and one that is no child of this process
	own := exec.Command("sleep", "60")
	if err := own.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = own.Process.Kill(); _ = own.Wait() }()
	out, err := exec.Command("sh", "-c", "sleep 60 >/dev/null 2>&1 & echo $!").Output()
	if err != nil {
		t.Fatal(err)
	}
	other, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		t.Fatal(err)
	}
	if p, err := os.FindProcess(other); err == nil {
		defer func() { _ = p.Kill() }()
	}
	_, start, _ := procStat(other)
	write(own.Process.Pid, "ours", "")
	write(other, "theirs", start)
	write(999999999, "gone", "")
	for session, want := range map[string]bool{"ours": false, "theirs": !startedByUs(other), "gone": false, "unknown": false} {
		if got := claudeOpenElsewhere(session); got != want {
			t.Errorf("%s: %v", session, got)
		}
	}
	if startedByUs(other) {
		t.Log("orphans are reparented to this process here: the other program's case was not checked")
	}
	if start != "" {
		write(other, "theirs", "1")
		if claudeOpenElsewhere("theirs") {
			t.Error("a reused pid counts")
		}
	}
}
