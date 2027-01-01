package main

import (
	"os"
	"path/filepath"
	"testing"

	"galopin/internal/decide"
)

// A --creds file and an enroll --output file outside galopin's folders are refused to
// the agent, and nothing beside them.
func TestTheAgentCannotReachThisPairingsFilesWhereverTheyAre(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	creds := filepath.Join(dir, "keys", "credentials.json")
	config := filepath.Join(dir, "project", "opencode.json")
	beside := filepath.Join(dir, "project", "main.go")
	for _, p := range []string{creds, config, beside} {
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	pr := machineProtected(home, filepath.Join(home, "state"), creds, config)
	for _, key := range []string{"read", "edit"} {
		for p, want := range map[string]bool{creds: true, config: true, beside: false} {
			_, hit := pr.OwnHit(decide.Request{Key: key, Patterns: []string{p}, Workspace: filepath.Dir(p)})
			if hit != want {
				t.Errorf("%s %s refused = %v, want %v", key, p, hit, want)
			}
		}
	}
	if !diffProtect(pr)(filepath.Dir(config), config) {
		t.Error("a change to the issued opencode.json is shown")
	}
}

// run --creds credentials.json, from a folder that is also a workspace.
func TestRelativeRunPathsAreProtected(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	dir, _ = os.Getwd()
	creds, state, err := absoluteRunPaths("credentials.json", "")
	if err != nil || creds != filepath.Join(dir, "credentials.json") || state != "" {
		t.Fatalf("absoluteRunPaths = %q, %q, %v", creds, state, err)
	}
	if _, state, _ = absoluteRunPaths("credentials.json", "state"); state != filepath.Join(dir, "state") {
		t.Errorf("the state folder is %q", state)
	}
	pr := machineProtected(t.TempDir(), resolveStateDir("", creds), creds, "")
	for _, name := range []string{"credentials.json", policyFileName} {
		if _, hit := pr.OwnHit(decide.Request{Key: "read", Patterns: []string{filepath.Join(dir, name)}, Workspace: dir}); !hit {
			t.Errorf("reading %s is not refused", name)
		}
	}
}
