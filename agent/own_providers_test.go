package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"galopin/internal/backend"
	"galopin/internal/decide"
	"galopin/internal/policy"
)

func boolPtr(b bool) *bool { return &b }

// A computer paired before policy.json recorded the choice: it is read from galopin's own
// opencode.json, and from nothing else. No file is rewritten.
func TestInferOwnProvidersFromTheRecordedOpencodeJSON(t *testing.T) {
	ours := `"provider": {"pystino": {"options": {"apiKey": "sec"}}}`
	cases := []struct {
		name, body string // "": no file
		recorded   *bool
		engine     string
		want       bool
	}{
		{name: "no allowlist", body: "{" + ours + "}", want: true},
		{name: "allowlist", body: `{"enabled_providers": ["pystino"], ` + ours + "}"},
		{name: "empty allowlist", body: `{"enabled_providers": [], ` + ours + "}"},
		{name: "recorded off wins", body: "{" + ours + "}", recorded: boolPtr(false)},
		{name: "missing"},
		{name: "unreadable", body: `{"provider":`},
		{name: "foreign: no gateway provider", body: `{"provider": {"other": {}}}`},
		{name: "foreign: another secret", body: `{"provider": {"pystino": {"options": {"apiKey": "x"}}}}`},
		{name: "vibe", body: "{" + ours + "}", engine: engineVibe},
		{name: "goose", body: "{" + ours + "}", engine: engineGoose},
	}
	for _, c := range cases {
		path := filepath.Join(t.TempDir(), "opencode.json")
		if c.body != "" {
			if err := os.WriteFile(path, []byte(c.body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		pol := policy.Policy{AllowEngineProviders: c.recorded}
		inferOwnProviders(&pol, &credentials{Engine: c.engine, OpencodeConfig: path, ShimSecret: "sec"}, decide.NewProtected("", filepath.Dir(path)))
		if pol.OwnProviders() != c.want {
			t.Errorf("%s: own providers = %v, want %v", c.name, pol.OwnProviders(), c.want)
		}
		if b, _ := os.ReadFile(path); string(b) != c.body {
			t.Errorf("%s: the file was rewritten", c.name)
		}
	}
}

// Keeping the engine's own providers is enough for their models, with no second option:
// the gate, the offer, the hello and the id filter agree.
func TestOwnProvidersAloneAllowOutsideModels(t *testing.T) {
	ctx := context.Background()
	offer := offerBack{models: []backend.Model{{ID: "free/x", ProviderID: "mistral"}}}
	pol := policy.Policy{AllowEngineProviders: boolPtr(true)}
	mc := &machine{engines: enginesOf(offer), pol: pol}
	if !mc.modelAllowed(ctx, mc.defaultBack(), "", "free/x") {
		t.Error("the gate refused a model of the kept providers")
	}
	if got, hidden, err := mc.offeredModels(ctx, mc.defaultBack(), ""); err != nil || len(got) != 1 || hidden != 0 {
		t.Errorf("offered = %v hidden = %d err = %v", got, hidden, err)
	}
	if !buildHelloBase(pol).Policy.AllowFreeModels {
		t.Error("hello does not report allowFreeModels, so Cerea would hide the models")
	}
	if got := pol.FilterModelIDs([]string{"free/x"}); len(got) != 1 {
		t.Errorf("FilterModelIDs = %v", got)
	}
	closed := &machine{engines: enginesOf(offer), pol: policy.Policy{AllowEngineProviders: boolPtr(false)}}
	if closed.modelAllowed(ctx, closed.defaultBack(), "", "free/x") || buildHelloBase(closed.pol).Policy.AllowFreeModels {
		t.Error("a machine without them allows them")
	}
}

// Vibe's web search follows the web rule. `policy set --no-vibe-search` turns it off
// and pairing again turns it back on.
func TestVibeSearchPolicySetAndPairingAgain(t *testing.T) {
	stubVibeSignIn(t, vibeSignIn{ok: true})
	srv := fakeEnrollServer(t)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("VIBE_HOME", "")
	creds := filepath.Join(t.TempDir(), "credentials.json")
	cfg := filepath.Join(vibeHomeFor(creds), "config.toml")
	enroll := func() policy.Policy {
		t.Helper()
		if err := runEnroll(enrollArgs(srv.URL, creds, "--engine", "vibe", "--allow-opencode-provider")); err != nil {
			t.Fatal(err)
		}
		return loadPol(t, creds)
	}
	searchIs := func(word string) {
		t.Helper()
		b, _ := os.ReadFile(cfg)
		if want := "[tools.web_search]\npermission = \"" + word + "\""; !strings.Contains(string(b), want) {
			t.Errorf("config lacks %q:\n%s", want, b)
		}
	}
	if p := enroll(); p.NoVibeSearch || !p.VibeSearchAllowed() {
		t.Errorf("policy = %+v", p)
	}
	searchIs("ask")
	if err := runPolicy([]string{"set", "--no-vibe-search", "--creds", creds}); err != nil {
		t.Fatal(err)
	}
	if p := loadPol(t, creds); !p.NoVibeSearch || p.VibeSearchAllowed() || !p.OutsideModelsAllowed() {
		t.Errorf("policy set: %+v", p)
	}
	var again policy.Policy
	out := captureStderr(t, func() { again = enroll() })
	if again.NoVibeSearch || !strings.Contains(out, "web search was off on this computer and is now on") {
		t.Errorf("pairing again: %+v\n%s", again, out)
	}
	searchIs("ask")
}

// `policy set` on an older computer leaves the choice unrecorded, so run still reads it
// from opencode.json.
func TestPolicySetKeepsAnUnrecordedChoiceUnrecorded(t *testing.T) {
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := policy.Save(policyPathFor(creds), policy.Default()); err != nil {
		t.Fatal(err)
	}
	if err := runPolicy([]string{"set", "--no-terminal", "--creds", creds}); err != nil {
		t.Fatal(err)
	}
	if p := loadPol(t, creds); p.AllowEngineProviders != nil {
		t.Errorf("policy set recorded a choice nobody made: %v", *p.AllowEngineProviders)
	}
}

// Only a file in a protected folder counts: one an agent could write says nothing, and a
// link from a protected folder to such a file says nothing either.
func TestInferOwnProvidersReadsOnlyAProtectedFile(t *testing.T) {
	state, elsewhere := t.TempDir(), t.TempDir()
	body := `{"provider": {"pystino": {"options": {"apiKey": "sec"}}}}`
	write := func(dir string) string {
		p := filepath.Join(dir, "opencode.json")
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	outside := write(elsewhere)
	link := filepath.Join(state, "linked.json")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]bool{write(state): true, outside: false, link: false} {
		var pol policy.Policy
		inferOwnProviders(&pol, &credentials{OpencodeConfig: path, ShimSecret: "sec"}, decide.NewProtected("", state))
		if pol.OwnProviders() != want {
			t.Errorf("%s: own providers = %v, want %v", path, pol.OwnProviders(), want)
		}
	}
}

// pairedBeforeTheRecord is an opencode pairing whose policy.json does not say whether
// opencode's own providers were kept, and whose opencode.json kept them.
func pairedBeforeTheRecord(t *testing.T) (dir, creds string) {
	t.Helper()
	srv := fakeEnrollServer(t)
	dir = t.TempDir()
	creds = filepath.Join(dir, "credentials.json")
	got := enrollIntoDiscover(t, srv, creds, "", false)
	body := `{"provider": {"pystino": {"options": {"apiKey": "` + got.ShimSecret + `"}}}}`
	if err := os.WriteFile(got.OpencodeConfig, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, policyFileName), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, creds
}

func TestPolicyShowReportsTheProvidersTheOpencodeJSONKept(t *testing.T) {
	dir, _ := pairedBeforeTheRecord(t)
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = w
	out := make(chan []byte)
	go func() { b, _ := io.ReadAll(r); out <- b }()
	err = runPolicyShow([]string{"--state-dir", dir})
	os.Stdout = old
	_ = w.Close()
	if got := string(<-out); err != nil || !strings.Contains(got, "allowEngineProviders: true") {
		t.Errorf("%v\n%s", err, got)
	}
}

// runAgent, whole: with no agent to start it serves connectors, and its hello already
// carries what the pairing's opencode.json says.
func TestRunAllowsTheProvidersTheOpencodeJSONKept(t *testing.T) {
	dir, creds := pairedBeforeTheRecord(t)
	got := make(chan map[string]any, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{"pystino-machine.v1"}})
		if err != nil {
			return
		}
		sc := &e2eServerConn{t: t, conn: conn}
		got <- sc.readUntilType("hello")
		sc.send(map[string]any{"type": "welcome", "deviceId": "dev1", "status": "paired"})
		<-r.Context().Done()
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- runAgent(ctx, &runOptions{cerea: srv.URL, credsPath: creds, stateDir: dir, noShim: true,
			noRefreshModels: true, backendKind: "acp"}) // no command: fails at once
	}()
	select {
	case hello := <-got:
		if p := hello["policy"].(map[string]any); p["allowFreeModels"] != true {
			t.Errorf("hello policy = %v", p)
		}
	case err := <-done:
		t.Fatalf("run ended early: %v", err)
	case <-time.After(15 * time.Second):
		t.Fatal("run never reached Cerea")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("run did not stop")
	}
}

// The removed --allow-free-models still parses, says it does nothing and writes nothing:
// an enroll turns off what an earlier pairing had.
func TestRetiredAllowFreeModelsFlag(t *testing.T) {
	srv := fakeEnrollServer(t)
	t.Setenv("HOME", t.TempDir())
	for _, flagWord := range []string{"--allow-free-models", "--allow-free-models=true", "--allow-free-models=false"} {
		creds := filepath.Join(t.TempDir(), "credentials.json")
		out := filepath.Join(t.TempDir(), "opencode.json")
		if err := os.WriteFile(policyPathFor(creds), []byte(`{"permission":{},"workspaceRoots":[],"allowFreeModels":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		var err error
		notes := captureStderr(t, func() { err = runEnroll(enrollArgs(srv.URL, creds, "--output", out, flagWord)) })
		if err != nil {
			t.Fatalf("%s: %v", flagWord, err)
		}
		if n := strings.Count(notes, "--allow-free-models was removed"); n != 1 || !strings.Contains(notes, "--allow-opencode-provider keeps opencode's own models") {
			t.Errorf("%s: note printed %d times:\n%s", flagWord, n, notes)
		}
		if !strings.Contains(notes, "models outside the gateway were allowed on this machine and no longer are") {
			t.Errorf("%s: turning the earlier pairing's free models off is not said:\n%s", flagWord, notes)
		}
		if p := loadPol(t, creds); p.AllowFreeModels || p.OutsideModelsAllowed() {
			t.Errorf("%s: policy = %+v", flagWord, p)
		}
		var cfg struct {
			Enabled []string `json:"enabled_providers"`
		}
		b, _ := os.ReadFile(out)
		if err := json.Unmarshal(b, &cfg); err != nil || strings.Join(cfg.Enabled, ",") != "pystino" {
			t.Errorf("%s: opencode.json (%v):\n%s", flagWord, err, b)
		}
	}
	if strings.Contains(enrollUsage, "allow-free-models") {
		t.Error("the help still offers --allow-free-models")
	}
}

func TestKeepOwnProvidersHintNamesTheEngine(t *testing.T) {
	for engine, want := range map[string]string{"": "opencode's own models", engineVibe: "Vibe's own providers", engineGoose: ""} {
		got := keepOwnProvidersHint(engine)
		if !strings.Contains(got, want) || strings.Contains(got, "--allow-opencode-provider") != (want != "") {
			t.Errorf("%q: %q", engine, got)
		}
	}
}

// A computer paired with allowFreeModels keeps it until it is enrolled again.
func TestEarlierAllowFreeModelsStillHonoured(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, policyFileName), []byte(`{"permission":{},"workspaceRoots":[],"allowFreeModels":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	pol, err := loadMachinePolicy(dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	mc := &machine{engines: enginesOf(offerBack{models: []backend.Model{{ID: "opencode/free", ProviderID: "opencode"}}}), pol: pol}
	if !mc.modelAllowed(context.Background(), mc.defaultBack(), "", "opencode/free") || !buildHelloBase(pol).Policy.AllowFreeModels {
		t.Error("an earlier choice is no longer honoured")
	}
	if !pinProviderAllowed("opencode/free", pol) {
		t.Error("an opencode pin is flagged")
	}
}
