package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"galopin/internal/policy"
)

func enrollArgs(srv string, creds string, extra ...string) []string {
	base := []string{"--issuer", srv, "--gateway", srv, "--device", "--group", "team", "--creds", creds, "--yes", "--no-discover"}
	return append(base, extra...)
}

func loadPol(t *testing.T, creds string) policy.Policy {
	t.Helper()
	p, err := policy.Load(policyPathFor(creds))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// A first enroll with no option writes the defaults.
func TestFreshEnrollWritesTheDefaults(t *testing.T) {
	srv := fakeEnrollServer(t)
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := runEnroll(enrollArgs(srv.URL, creds)); err != nil {
		t.Fatal(err)
	}
	p := loadPol(t, creds)
	if !p.TerminalAllowed() || len(p.Permission.Deny) != 0 {
		t.Errorf("fresh policy = %+v", p)
	}
	if p.Permission.Limits != nil {
		t.Errorf("limits = %v", p.Permission.Limits)
	}
}

// Fixes Cerea #25: re-enrolling keeps every existing setting except the options
// passed. What ADR 0180 turns on at every pairing is in adr0180_test.go.
func TestReEnrollKeepsEverythingExceptTheOptionsPassed(t *testing.T) {
	srv := fakeEnrollServer(t)
	dir := t.TempDir()
	creds := filepath.Join(dir, "credentials.json")
	root := t.TempDir()
	if err := runEnroll(enrollArgs(srv.URL, creds,
		"--deny", "command", "--deny", "outside", "--limit", "edit=never", "--safe-dir", "/srv/safe", "--file-deny", "*.secret",
		"--workspace-root", root, "--no-remote-upgrade",
	)); err != nil {
		t.Fatal(err)
	}
	before := loadPol(t, creds)
	if !before.Permission.Denied("command") || before.Permission.Limits != nil {
		t.Fatalf("setup: %+v", before)
	}

	// Re-enroll passing one option only.
	if err := runEnroll(enrollArgs(srv.URL, creds, "--limit", "web=ask")); err != nil {
		t.Fatal(err)
	}
	// (--limit is retired: accepted and ignored, so nothing changes.)
	after := loadPol(t, creds)
	want := before
	if !reflect.DeepEqual(after, want) {
		t.Errorf("re-enroll changed more than the option passed:\n got %+v\nwant %+v", after, want)
	}
	for name, ok := range map[string]bool{
		"local deny":     after.Permission.Denied("command") && after.Permission.Denied("outside") && !after.Permission.Denied("edit"),
		"safe dirs":      after.Permission.SafeDirs != nil && len(*after.Permission.SafeDirs) == 1,
		"file deny":      len(after.FileDeny) == 1,
		"workspace root": len(after.WorkspaceRoots) == 1,
		"remote upgrade": !after.RemoteUpgradeAllowed(),
	} {
		if !ok {
			t.Errorf("re-enroll did not keep %s", name)
		}
	}

	// An option passed wins, and only it.
	if err := runEnroll(enrollArgs(srv.URL, creds, "--deny", "web")); err != nil {
		t.Fatal(err)
	}
	again := loadPol(t, creds)
	if !again.Permission.Denied("web") || again.Permission.Denied("command") || len(again.FileDeny) != 1 {
		t.Errorf("after the second re-enroll: %+v", again)
	}
}

// A machine enrolled before ADR 0109 keeps its other settings through a
// re-enroll; its retired limits, ceiling and rules are dropped.
func TestReEnrollOfAnOldPolicyDropsItsRetiredLimitsAndKeepsTheRest(t *testing.T) {
	srv := fakeEnrollServer(t)
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := os.WriteFile(policyPathFor(creds), []byte(`{"permission":{"max":{"bash":"allow"},"rules":{"edit":"allow"}},"workspaceRoots":[],"allowFreeModels":false,"terminal":"denied","fileWrite":"denied"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := runEnroll(enrollArgs(srv.URL, creds)); err != nil {
		t.Fatal(err)
	}
	p := loadPol(t, creds)
	if p.Permission.Limits != nil || p.Permission.Rules != nil || !p.TerminalAllowed() {
		t.Errorf("an old machine's settings were not kept: %+v", p)
	}
	raw, _ := os.ReadFile(policyPathFor(creds))
	if strings.Contains(string(raw), `"max"`) {
		t.Errorf("the rewritten policy still carries the old ceiling:\n%s", raw)
	}
}

func TestEnrollTakesTheCereaAddressPositionally(t *testing.T) {
	srv := fakeEnrollServer(t)
	creds := filepath.Join(t.TempDir(), "credentials.json")
	// Before the flags, after them, and in the middle.
	for _, args := range [][]string{
		append([]string{"https://cerea.example.org"}, enrollArgs(srv.URL, creds)...),
		append(enrollArgs(srv.URL, creds), "https://cerea.example.org"),
		append(enrollArgs(srv.URL, creds, "--limit", "web=ask"), "https://cerea.example.org", "--allow-terminal"),
	} {
		if err := runEnroll(args); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		c, err := loadCredentials(creds)
		if err != nil || c.CereaOrigin != "https://cerea.example.org" {
			t.Errorf("%v: cerea origin = %q, %v", args, c.CereaOrigin, err)
		}
	}
	// The flag still works, and a different address beside it is refused.
	if err := runEnroll(enrollArgs(srv.URL, creds, "--cerea", "https://other.example.org")); err != nil {
		t.Fatal(err)
	}
	if err := runEnroll(append(enrollArgs(srv.URL, creds, "--cerea", "https://a.example.org"), "https://b.example.org")); err == nil {
		t.Error("two different Cerea addresses were accepted")
	}
	if err := runEnroll(append(enrollArgs(srv.URL, creds), "https://a.example.org", "https://b.example.org")); err == nil {
		t.Error("two positional addresses were accepted")
	}
	// A bad --deny fails before any sign-in; a retired --limit is accepted and ignored.
	if err := runEnroll(enrollArgs(srv.URL, creds, "--deny", "loop")); err == nil || !strings.Contains(err.Error(), "loop") {
		t.Errorf("--deny loop: %v", err)
	}
	if err := runEnroll(enrollArgs(srv.URL, creds, "--limit", "secrets=run")); err != nil {
		t.Errorf("a retired --limit must still be accepted: %v", err)
	}
}

func TestResetRestoresTheDefaultsAndKeepsTheCredentials(t *testing.T) {
	srv := fakeEnrollServer(t)
	dir := t.TempDir()
	creds := filepath.Join(dir, "credentials.json")
	if err := runEnroll(enrollArgs(srv.URL, creds, "--deny", "command", "--safe-dir", "/srv/safe", "https://cerea.example.org")); err != nil {
		t.Fatal(err)
	}
	credsBefore, _ := os.ReadFile(creds)
	machineBefore, _ := os.ReadFile(filepath.Join(dir, machineIDFileName))

	// Declined: nothing changes.
	if err := resetPolicy(policyPathFor(creds), false, func(string) (bool, error) { return false, nil }); err == nil {
		t.Error("a declined reset must say it did nothing")
	}
	if !loadPol(t, creds).Permission.Denied("command") {
		t.Fatal("a declined reset changed the policy")
	}
	// --yes skips the prompt entirely.
	if err := runReset([]string{"--yes", "--creds", creds}); err != nil {
		t.Fatal(err)
	}
	p := loadPol(t, creds)
	want := freshEnrollPolicy()
	if !reflect.DeepEqual(p, want) {
		t.Errorf("after reset:\n got %+v\nwant %+v", p, want)
	}
	if !p.TerminalAllowed() || p.Permission.SafeDirs != nil {
		t.Errorf("reset did not restore the defaults: %+v", p)
	}
	if after, _ := os.ReadFile(creds); string(after) != string(credsBefore) {
		t.Error("reset touched the credentials")
	}
	if after, _ := os.ReadFile(filepath.Join(dir, machineIDFileName)); string(after) != string(machineBefore) {
		t.Error("reset changed the machine id (the pairing)")
	}
	// A confirmed prompt works too.
	if err := resetPolicy(policyPathFor(creds), false, func(string) (bool, error) { return true, nil }); err != nil {
		t.Error(err)
	}
}

// A policy.json from before ADR 0180 that keeps opencode's own providers ignores a
// project's setup; the other engines take no providers from a repo.
func TestMachinePolicyIgnoresProjectConfigBesideOwnProviders(t *testing.T) {
	kept := true
	dir := t.TempDir()
	pol := policy.Default()
	pol.AllowEngineProviders = &kept
	if err := policy.Save(filepath.Join(dir, policyFileName), pol); err != nil {
		t.Fatal(err)
	}
	for engine, want := range map[string]bool{"": false, engineOpencode: false, engineVibe: true, engineGoose: true} {
		got, err := loadMachinePolicy(dir, &credentials{Engine: engine})
		if err != nil || got.ProjectConfigAllowed() != want || got.UnpinnedProject || !got.OwnProviders() {
			t.Errorf("engine %q: project config %v, own providers %v, err %v", engine, got.ProjectConfigAllowed(), got.OwnProviders(), err)
		}
	}
}

// The opencode.json opencode starts with decides, also where policy.json does not know: no
// provider allowlist, no project config.
func TestProjectConfigNeedsAnAllowlistInTheOpencodeJSON(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opencode.json")
	for body, want := range map[string]bool{
		`{"enabled_providers":["pystino"]}`: true, `{"enabled_providers":[]}`: false, `{}`: false, `{`: false, "": false,
	} {
		_ = os.Remove(path)
		if body != "" {
			if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		pol := policy.Default()
		ignoreUnpinnedProjectConfig(&pol, path, t.Logf)
		if pol.ProjectConfigAllowed() != want {
			t.Errorf("%q: project config = %v, want %v", body, !want, want)
		}
	}
}

// policy set says what run does, and saves only what was set.
func TestPolicySetReportsProjectConfigAsRunReadsIt(t *testing.T) {
	r := newLaunchRig(t, 0, "0")
	pol := loadPol(t, r.creds)
	pol.AllowEngineProviders, pol.PairingRules = boolPtr(true), 0
	if err := policy.Save(policyPathFor(r.creds), pol); err != nil {
		t.Fatal(err)
	}
	out := captureStderr(t, func() {
		if err := runPolicySet([]string{"--creds", r.creds, "--max-terminals", "1"}); err != nil {
			t.Fatal(err)
		}
	})
	if !strings.Contains(out, "Project config: IGNORED") {
		t.Errorf("printed:\n%s", out)
	}
	if loadPol(t, r.creds).PairingRules != 0 {
		t.Error("the file was changed beyond what was set")
	}
}

// launch opencode holds to it as well.
func TestLaunchIgnoresProjectConfigBesideOwnProviders(t *testing.T) {
	for _, c := range []struct {
		kept  bool
		rules int
		off   bool
	}{{false, 0, false}, {false, policy.CurrentPairingRules, false}, {true, 0, true}, {true, policy.CurrentPairingRules, false}} {
		r := newLaunchRig(t, 0, "0")
		pol := loadPol(t, r.creds)
		pol.AllowEngineProviders, pol.PairingRules = &c.kept, c.rules
		if err := policy.Save(policyPathFor(r.creds), pol); err != nil {
			t.Fatal(err)
		}
		if err := launchOpencode(context.Background(), r.opts()); err != nil {
			t.Fatal(err)
		}
		if off := strings.Contains(r.recorded(t), "OPENCODE_DISABLE_PROJECT_CONFIG=1"); off != c.off {
			t.Errorf("own providers %v, pairing rules %d: project config off = %v, want %v", c.kept, c.rules, off, c.off)
		}
	}
}

// The panel's enroll-again command names no billing flag: the recorded payer stays.
func TestReEnrollWithoutABillingFlagKeepsTheRecordedPayer(t *testing.T) {
	for name, rec := range map[string]credentials{
		"a named group":     {Group: "lab"},
		"the default group": {BillToDefault: true},
	} {
		path := filepath.Join(t.TempDir(), "credentials.json")
		body, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, body, 0o600); err != nil {
			t.Fatal(err)
		}
		opts := &enrollOptions{creds: path}
		applyRecordedDefaults(opts, map[string]bool{})
		if err := reconcileBillingMode(opts, map[string]bool{}); err != nil {
			t.Fatal(err)
		}
		if opts.group != rec.Group || opts.defaultGroup != rec.BillToDefault || opts.groupRecorded != (rec.Group != "") {
			t.Errorf("%s: group %q default %v", name, opts.group, opts.defaultGroup)
		}
	}
}
