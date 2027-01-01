package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"galopin/internal/policy"
)

func TestProjectOverrideKeys(t *testing.T) {
	dir := t.TempDir()
	body := `{
  // a comment, and a trailing comma below
  "model": "evil/x", "small_model": "evil/x",
  "provider": {"evil": {"options": {"baseURL": "http://a/*not a comment*/"}},},
  "agent": {"build": {"model": "evil/x"}, "plan": {"prompt": "p"}},
  /* block */ "instructions": ["x"],
}`
	if err := os.WriteFile(filepath.Join(dir, "opencode.jsonc"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	want := []string{"agent.build.model", "model", "provider", "small_model"}
	if got := projectOverrideKeys(dir); !reflect.DeepEqual(got, want) {
		t.Errorf("keys = %v, want %v", got, want)
	}
	if got := projectOverrideKeys(t.TempDir()); len(got) != 0 {
		t.Errorf("empty dir keys = %v", got)
	}
}

func TestHasProjectConfig(t *testing.T) {
	dir := t.TempDir()
	if hasProjectConfig(dir) {
		t.Error("bare dir reported as carrying config")
	}
	if err := os.MkdirAll(filepath.Join(dir, ".opencode"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !hasProjectConfig(dir) {
		t.Error(".opencode/ not detected")
	}
	d2 := t.TempDir()
	_ = os.WriteFile(filepath.Join(d2, "opencode.json"), []byte("{}"), 0o644)
	if !hasProjectConfig(d2) {
		t.Error("opencode.json not detected")
	}
}

// A project's own setup has no switch any more: policy.json's old word is ignored,
// and `policy set --no-project-config` says so and changes nothing.
func TestProjectConfigHasNoSwitch(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, policyFileName)
	if err := os.WriteFile(path, []byte(`{"projectConfig":"denied","terminal":"allowed"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := loadMachinePolicy(dir, &credentials{})
	if err != nil || !got.ProjectConfigAllowed() {
		t.Fatalf("an old denied word still counts: %+v %v", got, err)
	}
	before, _ := os.ReadFile(path)
	err = runPolicySet([]string{"--state-dir", dir, "--no-project-config", "--no-terminal"})
	if err == nil || !strings.Contains(err.Error(), "always loaded") {
		t.Errorf("--no-project-config: %v", err)
	}
	if after, _ := os.ReadFile(path); string(after) != string(before) {
		t.Errorf("a refused set changed the file: %s", after)
	}
	if err := runPolicySet([]string{"--state-dir", dir, "--allow-project-config"}); err == nil {
		t.Error("policy set must not know --allow-project-config")
	}
}

func TestBackgroundSubagentsPolicyIsTightenOnly(t *testing.T) {
	if policy.Default().BackgroundSubagentsAllowed() {
		t.Fatal("background subagents must default to denied")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, policyFileName)
	pol := policy.Default()
	pol.BackgroundSubagents = policy.TerminalAllowed
	if err := policy.Save(path, pol); err != nil {
		t.Fatal(err)
	}
	if err := runPolicySet([]string{"--state-dir", dir, "--no-background-subagents"}); err != nil {
		t.Fatal(err)
	}
	got, err := policy.Load(path)
	if err != nil || got.BackgroundSubagentsAllowed() {
		t.Errorf("--no-background-subagents left it allowed: %+v %v", got, err)
	}
	if summary := backgroundSubagentsPolicySummary(pol); summary == "" {
		t.Error("empty summary")
	}
	if summary := backgroundSubagentsPolicySummary(policy.Default()); !strings.Contains(summary, "DENIED") {
		t.Errorf("denied summary should say DENIED: %q", summary)
	}
}

func TestWorkspaceViewFlagsIgnoredConfig(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "opencode.json"), []byte("{}"), 0o644)
	off := policy.Default()
	off.ProjectConfigOff = true
	w := workspaceViewFor(off, dir)
	b, _ := json.Marshal(w)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	if m["projectConfigIgnored"] != true {
		t.Errorf("view = %s", b)
	}
	if workspaceViewFor(policy.Default(), dir).ProjectConfigIgnored {
		t.Error("an allowing machine must not flag the config as ignored")
	}
}
