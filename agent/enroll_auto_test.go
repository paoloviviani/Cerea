package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnrollEngineAuto(t *testing.T) {
	saved, inBox := userBinDirs, inContainerForAgents
	userBinDirs = func() []string { return nil }
	inContainerForAgents = func() bool { return false }
	t.Cleanup(func() { userBinDirs, inContainerForAgents = saved, inBox })
	srv := fakeEnrollServer(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	t.Setenv("GALOPIN_GOOSE_BIN", "")
	t.Setenv("GALOPIN_VIBE_BIN", "")
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	install := func(name string) {
		writeFile(t, filepath.Join(bin, name), "#!/bin/sh\necho opencode, Mistral Vibe, an ACP agent\n")
		if err := os.Chmod(filepath.Join(bin, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	paired := func() string {
		t.Helper()
		creds := filepath.Join(t.TempDir(), "credentials.json")
		if _, err := runEnrollSaying(t, enrollArgs(srv.URL, creds, "--engine", "auto")); err != nil {
			t.Fatal(err)
		}
		rec, err := loadCredentials(creds)
		if err != nil {
			t.Fatal(err)
		}
		if rec.Engine == "" {
			return engineOpencode
		}
		return rec.Engine
	}
	for _, step := range []struct{ install, want string }{
		{"", engineOpencode}, // none: the one the installer puts there
		{"goose", engineGoose},
		{"vibe-acp", engineVibe},
		{"opencode", engineOpencode},
	} {
		if step.install != "" {
			install(step.install)
		}
		if got := paired(); got != step.want {
			t.Errorf("after installing %q: paired with %q, want %q", step.install, got, step.want)
		}
	}

	inContainerForAgents = func() bool { return true }
	if err := os.Remove(filepath.Join(bin, "opencode")); err != nil {
		t.Fatal(err)
	}
	if got := paired(); got != engineOpencode {
		t.Errorf("in a container, with the user's own goose and Vibe only: paired with %q", got)
	}
	inContainerForAgents = func() bool { return false }

	out, err := runEnrollSaying(t, enrollArgs(srv.URL, filepath.Join(t.TempDir(), "c.json"), "--engine", "goose"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "your own install at "+filepath.Join(bin, "goose")) {
		t.Errorf("enroll does not say which goose runs: %s", out)
	}
}
