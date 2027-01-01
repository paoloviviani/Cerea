package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	backendacp "galopin/internal/backend/acp"
	"galopin/internal/policy"
)

// Vibe's own built-in Mistral provider, kept with `enroll --allow-opencode-provider`
// (policy.AllowEngineProviders), the way opencode keeps its own providers: ADR 0089 and 0125.
// The user signs in with Vibe itself; galopin has no login.

func vibeTestModels() []vibeModel {
	return []vibeModel{{ID: "alpha", Display: "Alpha", Context: 50000, Images: true}, {ID: "beta", Context: 20000}}
}

// With the opt-in off the generated file is byte-for-byte the one galopin wrote before the
// option existed (testdata is that file, rendered by the code at the time).
func TestVibeConfigWithoutEngineProvidersIsUnchanged(t *testing.T) {
	want, err := os.ReadFile("testdata/vibe-config-off.golden.toml")
	if err != nil {
		t.Fatal(err)
	}
	if got := vibeConfigTOML("127.0.0.1:41871", "sec", vibeTestModels()); got != string(want) {
		t.Errorf("config changed with the opt-in off:\n%s\nwant:\n%s", got, want)
	}
	home := filepath.Join(t.TempDir(), "vibe")
	creds := &credentials{ShimPort: 41871, ShimSecret: "sec"}
	if err := writeVibeEngineConfigWith(home, creds, []gatewayModel{{ID: "alpha", ContextWindow: 50000}}, usualVibeOwn(false), true); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(home, "config.toml"))
	if strings.Contains(string(b), "mistral") {
		t.Errorf("Mistral in the config with the opt-in off:\n%s", b)
	}
}

func TestVibeConfigWithEngineProvidersAddsMistralProviderAndModels(t *testing.T) {
	home := filepath.Join(t.TempDir(), "vibe")
	creds := &credentials{ShimPort: 41871, ShimSecret: "sec"}
	if err := writeVibeEngineConfigWith(home, creds, []gatewayModel{{ID: "beta", ContextWindow: 50000}, {ID: "alpha", ContextWindow: 50000}}, usualVibeOwn(true), true); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(home, "config.toml"))
	cfg := string(b)
	for _, want := range []string{
		`active_model = "alpha"`, // the gateway default stays the active model
		`allowed_models = ["alpha", "beta", "mistral-large-4-0", "mistral-vibe-cli-latest", "mistral-5-flash", "mistral-5-nano"]`,
		"[[providers]]\nname = \"mistral\"\napi_base = \"https://api.mistral.ai/v1\"\napi_key_env_var = \"MISTRAL_API_KEY\"\nbrowser_auth_base_url = \"https://console.mistral.ai\"\nbrowser_auth_api_base_url = \"https://console.mistral.ai/api\"\nbackend = \"mistral\"",
		"name = \"mistral-large-4-0\"\nprovider = \"mistral\"\nalias = \"mistral-large-4-0\"",
		"name = \"mistral-vibe-cli-latest\"\nprovider = \"mistral\"\nalias = \"mistral-medium-3.5\"",
		"max_context_length = 1048576",
		"max_context_length = 262144",
	} {
		if !strings.Contains(cfg, want) {
			t.Errorf("config lacks %q:\n%s", want, cfg)
		}
	}
	// galopin's own provider is still there, and no key is written anywhere in the file.
	if !strings.Contains(cfg, `name = "galopin"`) || strings.Contains(strings.ToLower(cfg), "sk-") {
		t.Errorf("config:\n%s", cfg)
	}
	// The discovery diff (readVibeModels) sees the gateway models only.
	got, _ := readVibeModels(filepath.Join(home, "config.toml"))
	if len(got) != 2 || got["alpha"] != 50000 || got["beta"] != 50000 {
		t.Errorf("readVibeModels = %v, want the gateway's two", got)
	}
}

// A gateway model that already has one of Mistral's aliases keeps it: Vibe refuses duplicates.
func TestVibeMistralModelWithAGatewayAliasIsListedUnderAnother(t *testing.T) {
	home := filepath.Join(t.TempDir(), "vibe")
	if err := writeVibeEngineConfigWith(home, &credentials{ShimPort: 1, ShimSecret: "s"}, []gatewayModel{{ID: "mistral-large-4-0", ContextWindow: 50000}}, usualVibeOwn(true), true); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(home, "config.toml"))
	if n := strings.Count(string(b), `alias = "mistral-large-4-0"`); n != 1 {
		t.Errorf("alias mistral-large-4-0 appears %d times:\n%s", n, b)
	}
	if !strings.Contains(string(b), `alias = "mistral-medium-3.5"`) {
		t.Errorf("the other Mistral model is gone:\n%s", b)
	}
}

// ADR 0125: only entries under galopin's provider are gateway models. Mistral's are free
// models: not stamped, so the gate refuses them when models outside the gateway are not allowed and offers them when they are.
func TestVibeMistralModelsAreNotGatewayModels(t *testing.T) {
	home := filepath.Join(t.TempDir(), "vibe")
	if err := writeVibeEngineConfigWith(home, &credentials{ShimPort: 1, ShimSecret: "s"}, []gatewayModel{{ID: "gw", ContextWindow: 50000}}, usualVibeOwn(true), true); err != nil {
		t.Fatal(err)
	}
	prov := vibeModelProvider(home)
	if got := prov("gw"); got != policy.GatewayProviderID {
		t.Errorf("gateway model stamped %q", got)
	}
	for _, id := range []string{"mistral-large-4-0", "mistral-medium-3.5", "own-account-mistral-5-flash", "own-account-mistral-5-nano"} {
		if got := prov(id); got != "" {
			t.Errorf("%s stamped %q: a user's own plan is not a gateway model", id, got)
		}
	}
	closed := &machine{engines: enginesOf(vibeBackendFor(home)), pol: policy.Default()}
	models, hidden, err := closed.offeredModels(context.Background(), closed.defaultBack(), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(models) != 1 || models[0].ID != "gw" || hidden != 4 {
		t.Errorf("closed machine offers %+v hidden %d, want only gw and 4 hidden", models, hidden)
	}
	pol := policy.Default()
	pol.AllowFreeModels = true
	open := &machine{engines: enginesOf(vibeBackendFor(home)), pol: pol}
	models, hidden, err = open.offeredModels(context.Background(), open.defaultBack(), "")
	if err != nil {
		t.Fatal(err)
	}
	if hidden != 0 || len(models) != 5 {
		t.Fatalf("open machine offers %d hidden %d: %+v", len(models), hidden, models)
	}
	for _, m := range models {
		if (m.ID == "gw") != (m.ProviderID == policy.GatewayProviderID) {
			t.Errorf("%s has provider %q", m.ID, m.ProviderID)
		}
		if m.ID != "gw" && !strings.HasPrefix(m.Label, "Mistral ") {
			t.Errorf("%s is labelled %q: want Vibe's own display name", m.ID, m.Label)
		}
	}
}

// The environment Vibe runs in: with the choice off, a MISTRAL_API_KEY in the shell is not
// passed on (nor are the other providers' variables); VIBE_HOME is galopin's; Vibe's keyring
// is not switched off, so the user's own keyring sign-in stays visible.
func TestVibeEnvStripsProviderKeysAndSetsGalopinsHome(t *testing.T) {
	env := vibeEnv("/state/vibe", []string{"PATH=/bin", "MISTRAL_API_KEY=stray", "OPENAI_API_KEY=o", "VIBE_HOME=/home/u/.vibe", "VIBE_TEST_DISABLE_KEYRING=1", "HOME=/home/u"})
	has := map[string]string{}
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		has[k] = v
	}
	for _, k := range []string{"MISTRAL_API_KEY", "OPENAI_API_KEY", "VIBE_TEST_DISABLE_KEYRING"} {
		if _, ok := has[k]; ok {
			t.Errorf("%s reaches Vibe", k)
		}
	}
	if has["VIBE_HOME"] != "/state/vibe" || has["HOME"] != "/home/u" {
		t.Errorf("env = %v", has)
	}
	if b, _ := os.ReadFile("engines/vibe.json"); strings.Contains(string(b), "KEYRING") {
		t.Error("engines/vibe.json sets a keyring knob: the user's own keyring sign-in must stay visible")
	}
}

func envMap(env []string) map[string]string {
	m := map[string]string{}
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		m[k] = v
	}
	return m
}

// The key never reaches the supervised Vibe's environment, with the choice on or off, from
// the shell or from the user's ~/.vibe/.env: Vibe's shell tool hands its environment to every
// command, so a key there is readable by any command or repo script. Only the OS keyring
// (which Vibe reads without putting the key in os.environ) carries a sign-in.
func TestVibeChildEnvNeverCarriesTheMistralKey(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("VIBE_HOME", "")
	if err := os.MkdirAll(filepath.Join(home, ".vibe"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".vibe", ".env"), []byte("MISTRAL_API_KEY=k-file\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	base := []string{"PATH=/bin", "HOME=" + home, "MISTRAL_API_KEY=k-shell", "MISTRAL_OTHER=x", "OPENAI_API_KEY=o"}
	for _, on := range []bool{false, true} {
		env := vibeManifest.environ("/state/vibe", base)
		for _, kv := range env {
			if strings.HasPrefix(kv, "MISTRAL_") || strings.Contains(kv, "k-shell") || strings.Contains(kv, "k-file") {
				t.Errorf("flag %v: %q reaches the child", on, kv)
			}
		}
		if envMap(env)["VIBE_HOME"] != "/state/vibe" {
			t.Errorf("flag %v: VIBE_HOME = %q", on, envMap(env)["VIBE_HOME"])
		}
	}
	if b, _ := os.ReadFile("engines/vibe.json"); !strings.Contains(string(b), `"MISTRAL_"`) {
		t.Error("engines/vibe.json no longer strips MISTRAL_")
	}
}

// The error hint is set on a Vibe machine that kept the engine's own providers only.
func TestVibeErrorHintOnlyWithEngineProviders(t *testing.T) {
	for _, on := range []bool{false, true} {
		pol := policy.Default()
		pol.AllowEngineProviders = &on
		var cfg backendacp.Config
		if err := vibeManifest.prepare(&cfg, t.TempDir(), pol, nil, t.Logf); err != nil {
			t.Fatal(err)
		}
		if (cfg.ErrorHint != nil) != on {
			t.Errorf("flag %v: ErrorHint set = %v", on, cfg.ErrorHint != nil)
		}
	}
}

// A sign-in method Vibe inferred is removed at start, so a later `vibe --setup` account
// sign-in (recorded in ~/.vibe only) is picked up from the keyring; any other file stays.
func TestVibeStartRemovesOnlyAnInferredAuthMechanism(t *testing.T) {
	for _, c := range []struct {
		name, body string // no body: no file
		kept       bool
	}{
		{"inferred api key", `{"version":1,"mechanism":"api_key","source":"inferred"}`, false},
		{"inferred oidc", `{"version":1,"mechanism":"oidc","source":"inferred"}`, false},
		{"explicit", `{"version":1,"mechanism":"api_key","source":"explicit"}`, true},
		{"no source", `{"version":1,"mechanism":"api_key"}`, true},
		{"malformed", `{"source":"inferred"`, true},
		{"missing", "", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			home := t.TempDir()
			path := filepath.Join(home, "auth_mechanism.json")
			if c.body != "" {
				if err := os.WriteFile(path, []byte(c.body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			var cfg backendacp.Config
			if err := vibeManifest.prepare(&cfg, home, policy.Default(), nil, t.Logf); err != nil {
				t.Fatal(err)
			}
			b, err := os.ReadFile(path)
			if c.kept && (err != nil || string(b) != c.body) {
				t.Errorf("file changed: %q, %v", b, err)
			}
			if !c.kept && !os.IsNotExist(err) {
				t.Errorf("file still there: %q, %v", b, err)
			}
		})
	}
}

// Vibe matches allowed_models on the model NAME: every entry must be some [[models]] name.
func TestVibeAllowedModelsAreModelNames(t *testing.T) {
	home := filepath.Join(t.TempDir(), "vibe")
	for _, gw := range [][]gatewayModel{
		{{ID: "alpha", ContextWindow: 50000}},
		{{ID: "mistral-large-4-0", ContextWindow: 50000}}, // alias collision: Mistral's is left out
	} {
		if err := writeVibeEngineConfigWith(home, &credentials{ShimPort: 1, ShimSecret: "s"}, gw, usualVibeOwn(true), true); err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(filepath.Join(home, "config.toml"))
		var allowed []string
		names := map[string]bool{}
		inModels := false
		for _, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(line, "[") {
				inModels = line == "[[models]]"
			}
			if v, ok := strings.CutPrefix(line, "allowed_models = "); ok {
				if err := json.Unmarshal([]byte(v), &allowed); err != nil {
					t.Fatal(err)
				}
			}
			if v, ok := strings.CutPrefix(line, "name = "); ok && inModels {
				n, _ := strconv.Unquote(v)
				names[n] = true
			}
		}
		for _, a := range allowed {
			if !names[a] {
				t.Errorf("allowed_models entry %q is no model name (names %v)", a, names)
			}
		}
		if len(allowed) != len(names) {
			t.Errorf("allowed %v vs models %v", allowed, names)
		}
		if gw[0].ID == "alpha" && !names["mistral-vibe-cli-latest"] {
			t.Error("Medium 3.5 (name mistral-vibe-cli-latest) is missing")
		}
	}
}

// web_search calls Mistral with whatever key Vibe finds: on only with Vibe's own
// providers kept and no --no-vibe-search, and "never" written out when off.
func TestVibeWebSearchFollowsOwnProviders(t *testing.T) {
	off, _ := os.ReadFile("testdata/vibe-config-off.golden.toml")
	if !strings.Contains(string(off), `disabled_tools = ["web_search"]`) || !strings.Contains(string(off), "[tools.web_search]\npermission = \"never\"") {
		t.Error("the flag-off config does not turn web_search off")
	}
	for _, c := range []struct{ providers, noSearch, on bool }{
		{false, false, false}, {false, true, false}, {true, false, true}, {true, true, false},
	} {
		pol := policy.Policy{AllowFreeModels: true, AllowEngineProviders: &c.providers, NoVibeSearch: c.noSearch}
		home := filepath.Join(t.TempDir(), "vibe")
		if err := writeVibeEngineConfigWith(home, &credentials{ShimPort: 1, ShimSecret: "s"}, []gatewayModel{{ID: "a", ContextWindow: 50000}}, usualVibeOwn(pol.OwnProviders()), pol.VibeSearchAllowed()); err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(filepath.Join(home, "config.toml"))
		want := "[tools.web_search]\npermission = \"never\""
		if c.on {
			want = "[tools.web_search]\npermission = \"ask\""
		}
		if !strings.Contains(string(b), want) || strings.Contains(string(b), `disabled_tools = ["web_search"]`) == c.on {
			t.Errorf("providers=%v noSearch=%v: want %q:\n%s", c.providers, c.noSearch, want, b)
		}
	}
}

// A start with search off turns it off in a config a skipped model refresh left on.
func TestVibeStartTurnsSearchOffInAStaleConfig(t *testing.T) {
	stubVibeSignIn(t, vibeSignIn{ok: true})
	home := filepath.Join(t.TempDir(), "vibe")
	if err := writeVibeEngineConfigWith(home, &credentials{ShimPort: 1, ShimSecret: "s"}, []gatewayModel{{ID: "a", ContextWindow: 50000}}, usualVibeOwn(true), true); err != nil {
		t.Fatal(err)
	}
	own := true
	for _, noSearch := range []bool{false, true} {
		pol := policy.Policy{AllowEngineProviders: &own, NoVibeSearch: noSearch}
		var cfg backendacp.Config
		if err := vibeManifest.prepare(&cfg, home, pol, nil, t.Logf); err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(filepath.Join(home, "config.toml"))
		if got := strings.Contains(string(b), "[tools.web_search]\npermission = \"never\""); got != noSearch {
			t.Errorf("noSearch=%v: off = %v:\n%s", noSearch, got, b)
		}
	}
}

func TestVibeErrorHintPointsToVibesOwnSignIn(t *testing.T) {
	expired := "Your Mistral sign-in has expired. Run `vibe --setup` to sign in again, then retry (or export MISTRAL_API_KEY in the environment for unattended runs)."
	for _, msg := range []string{"Missing API key for mistral provider.", "Sign in to Mistral to continue.", "acp: session/set_model failed: rpc error -32000: Missing API key for mistral provider.",
		expired, "Your Mistral sign-in cannot be used."} {
		if h := vibeErrorHint(msg); !strings.Contains(h, "galopin launch vibe -- --setup") {
			t.Errorf("%q -> %q", msg, h)
		} else if strings.Contains(h, vibeMistralKeyVar) {
			t.Errorf("%q advises the environment: %q", msg, h)
		}
	}
	for _, msg := range []string{"Session not found: x", "Missing API key for galopin provider.", ""} {
		if h := vibeErrorHint(msg); msg != "Missing API key for galopin provider." && h != "" {
			t.Errorf("%q hinted %q", msg, h)
		}
	}
}

// ---- enroll ----

func TestEnrollAllowOpencodeProviderOnVibeIsPersistedShownAndKept(t *testing.T) {
	stubVibeSignIn(t, vibeSignIn{ok: true})
	srv := fakeEnrollServer(t)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("VIBE_HOME", "")
	creds := filepath.Join(t.TempDir(), "credentials.json")

	if err := runEnroll(enrollArgs(srv.URL, creds, "--engine", "vibe")); err != nil {
		t.Fatal(err)
	}
	if p := loadPol(t, creds); p.OwnProviders() {
		t.Fatal("the engine's own providers are kept by default")
	}
	cfgPath := filepath.Join(vibeHomeFor(creds), "config.toml")
	if b, _ := os.ReadFile(cfgPath); strings.Contains(string(b), "mistral") {
		t.Fatalf("default enroll wrote Mistral:\n%s", b)
	}

	// Keeping the provider writes no allowFreeModels.
	if err := runEnroll(enrollArgs(srv.URL, creds, "--allow-opencode-provider")); err != nil {
		t.Fatal(err)
	}
	p := loadPol(t, creds)
	if !p.OwnProviders() || p.AllowFreeModels {
		t.Fatalf("policy = %+v", p)
	}
	if b, _ := os.ReadFile(cfgPath); !strings.Contains(string(b), `provider = "mistral"`) || !strings.Contains(string(b), `display_name = "Mistral Large 4 (your Mistral account)"`) {
		t.Fatalf("no Mistral in the config:\n%s", b)
	}
	// Like opencode (which rebuilds opencode.json from the flag on every enroll), the flag
	// is read on each enroll: a re-enroll that repeats it keeps the choice...
	if err := runEnroll(enrollArgs(srv.URL, creds, "--allow-opencode-provider")); err != nil {
		t.Fatal(err)
	}
	if p := loadPol(t, creds); !p.OwnProviders() || p.AllowFreeModels {
		t.Errorf("re-enroll with the flag lost the choice: %+v", p)
	}
	out, err := captureStdout(t, func() error { return runPolicyShow([]string{"--creds", creds}) })
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "allowEngineProviders: true") {
		t.Errorf("policy show:\n%s", out)
	}
	// ...and one without it turns it off, config included; other settings are kept.
	if err := runEnroll(enrollArgs(srv.URL, creds)); err != nil {
		t.Fatal(err)
	}
	if p := loadPol(t, creds); p.OwnProviders() || p.AllowFreeModels {
		t.Errorf("re-enroll without the flag: %+v, want it off", p)
	}
	if b, _ := os.ReadFile(cfgPath); strings.Contains(string(b), "mistral") {
		t.Errorf("re-enroll without the flag kept Mistral in the config:\n%s", b)
	}
	// Back on, then a switch to another engine drops it (goose has no built-in providers here).
	if err := runEnroll(enrollArgs(srv.URL, creds, "--allow-opencode-provider")); err != nil {
		t.Fatal(err)
	}
	if p := loadPol(t, creds); !p.OwnProviders() {
		t.Fatalf("not back on: %+v", p)
	}
	// Switching the machine to another engine drops it (goose has no built-in providers here).
	if err := runEnroll(enrollArgs(srv.URL, creds, "--engine", "goose")); err != nil {
		t.Fatal(err)
	}
	if p := loadPol(t, creds); p.OwnProviders() {
		t.Errorf("the choice survived a switch to goose: %+v", p)
	}
}

// On opencode the choice is in opencode.json (enabled_providers) and in policy.json, so
// that run knows it.
func TestEnrollAllowOpencodeProviderOnOpencodeRecordsIt(t *testing.T) {
	srv := fakeEnrollServer(t)
	t.Setenv("HOME", t.TempDir())
	creds := filepath.Join(t.TempDir(), "credentials.json")
	out := filepath.Join(t.TempDir(), "opencode.json")
	for _, on := range []bool{true, false} {
		args := []string{"--output", out}
		if on {
			args = append(args, "--allow-opencode-provider")
		}
		if err := runEnroll(enrollArgs(srv.URL, creds, args...)); err != nil {
			t.Fatal(err)
		}
		p := loadPol(t, creds)
		if p.AllowEngineProviders == nil || p.OwnProviders() != on || p.OutsideModelsAllowed() != on {
			t.Errorf("flag %v: policy = %+v", on, p)
		}
		cfg, _ := os.ReadFile(out)
		if strings.Contains(string(cfg), `"enabled_providers"`) == on {
			t.Errorf("flag %v: opencode.json:\n%s", on, cfg)
		}
	}
}

// run's model refresh rewrites the config from the policy on disk.
func TestRefreshVibeConfigFollowsThePolicy(t *testing.T) {
	stubVibeSignIn(t, vibeSignIn{ok: true})
	srv := fakeEnrollServer(t)
	t.Setenv("HOME", t.TempDir())
	t.Setenv("VIBE_HOME", "")
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := runEnroll(enrollArgs(srv.URL, creds, "--engine", "vibe", "--allow-opencode-provider")); err != nil {
		t.Fatal(err)
	}
	rec, err := loadCredentials(creds)
	if err != nil {
		t.Fatal(err)
	}
	token := func(context.Context) (string, error) { return "at", nil }
	if _, err := refreshVibeConfig(context.Background(), rec, creds, token); err != nil {
		t.Fatal(err)
	}
	cfg, _ := os.ReadFile(filepath.Join(vibeHomeFor(creds), "config.toml"))
	if !strings.Contains(string(cfg), `name = "gw-model"`) || !strings.Contains(string(cfg), `alias = "mistral-large-4-0"`) {
		t.Errorf("refreshed config:\n%s", cfg)
	}
	// a computer paired with own providers before the search existed gets it here
	if !strings.Contains(string(cfg), "[tools.web_search]\npermission = \"ask\"") {
		t.Errorf("the refreshed config leaves search off:\n%s", cfg)
	}
	// Signed out: the models and the search go, the choice stays.
	stubVibeSignIn(t, vibeSignIn{})
	if _, err := refreshVibeConfig(context.Background(), rec, creds, token); err != nil {
		t.Fatal(err)
	}
	if cfg, _ := os.ReadFile(filepath.Join(vibeHomeFor(creds), "config.toml")); strings.Contains(string(cfg), "mistral-large") || strings.Contains(string(cfg), "[tools.web_search]\npermission = \"ask\"") {
		t.Errorf("without a sign-in the config offers Mistral:\n%s", cfg)
	}
	stubVibeSignIn(t, vibeSignIn{ok: true})
	// The choice off (policy reset to the defaults): the refresh drops Mistral again.
	if err := policy.Save(policyPathFor(creds), policy.Default()); err != nil {
		t.Fatal(err)
	}
	if _, err := refreshVibeConfig(context.Background(), rec, creds, token); err != nil {
		t.Fatal(err)
	}
	cfg, _ = os.ReadFile(filepath.Join(vibeHomeFor(creds), "config.toml"))
	if strings.Contains(string(cfg), "mistral") {
		t.Errorf("Mistral stayed after the choice went away:\n%s", cfg)
	}
}

// A gateway model under one of Mistral's aliases keeps it, and the user's own moves to
// "own-account-<alias>"; the two Mistral 5 models never take a gateway's id.
func TestVibeOwnModelsNeverShareAGatewayModelsID(t *testing.T) {
	home := filepath.Join(t.TempDir(), "vibe")
	gw := []gatewayModel{{ID: "mistral-large-4-0", ContextWindow: 40000}, {ID: "mistral-5-flash", ContextWindow: 40000}}
	if err := writeVibeEngineConfigWith(home, &credentials{ShimPort: 1, ShimSecret: "s"}, gw, usualVibeOwn(true), true); err != nil {
		t.Fatal(err)
	}
	prov := vibeModelProvider(home)
	for _, id := range []string{"mistral-large-4-0", "mistral-5-flash"} {
		if prov(id) != policy.GatewayProviderID {
			t.Errorf("%s is not the gateway's", id)
		}
	}
	labels := map[string]string{}
	entries, _ := vibeConfigEntries(home)
	for _, e := range entries {
		if labels[e.alias] != "" {
			t.Errorf("alias %s twice", e.alias)
		}
		labels[e.alias] = e.label
		if e.provider == vibeMistralProvider && !strings.HasSuffix(e.label, " (your Mistral account)") {
			t.Errorf("%s is labelled %q", e.alias, e.label)
		}
	}
	for _, id := range []string{"own-account-mistral-large-4-0", "mistral-medium-3.5", "own-account-mistral-5-flash", "own-account-mistral-5-nano"} {
		if labels[id] == "" || prov(id) != "" {
			t.Errorf("own model %s: label %q provider %q", id, labels[id], prov(id))
		}
	}
	cfg, _ := os.ReadFile(filepath.Join(home, "config.toml"))
	if !strings.Contains(string(cfg), "allowed_models = [\"mistral-5-flash\", \"mistral-large-4-0\", \"mistral-vibe-cli-latest\", \"mistral-5-nano\"]") {
		t.Errorf("allowed_models:\n%s", cfg)
	}
}

func TestVibeModelErrorHintOnlyForOwnModels(t *testing.T) {
	home := filepath.Join(t.TempDir(), "vibe")
	if err := writeVibeEngineConfigWith(home, &credentials{ShimPort: 1, ShimSecret: "s"}, []gatewayModel{{ID: "gw", ContextWindow: 40000}}, usualVibeOwn(true), true); err != nil {
		t.Fatal(err)
	}
	hint := vibeModelErrorHint(home)
	const refused = "The model provider refused this request: nope."
	if got := hint("own-account-mistral-5-nano", refused); !strings.HasPrefix(got, "The model provider refused this request: nope. ") || !strings.Contains(got, "may not include this model") {
		t.Errorf("own model: %q", got)
	}
	if got := hint("gw", refused); got != "" {
		t.Errorf("gateway model: %q", got)
	}
	if got := hint("own-account-mistral-5-nano", "Rate limit exceeded"); got != "" {
		t.Errorf("another error: %q", got)
	}
}

// With outside models switched off in Cerea, a config left by an earlier run loses them at start.
func TestVibeStartDropsOwnModelsWhenCereaDisallowsThem(t *testing.T) {
	home := t.TempDir()
	own := "[[models]]\nname = \"mine\"\nprovider = " + tomlString(vibeMistralProvider) + "\n"
	path := filepath.Join(home, "config.toml")
	if err := os.WriteFile(path, []byte("allowed_models = [\"mine\"]\n\n"+own), 0o600); err != nil {
		t.Fatal(err)
	}
	no := false
	gate := policy.LoadOwnModelsGate(filepath.Join(t.TempDir(), ownModelsFileName))
	if _, err := gate.Set(&no); err != nil {
		t.Fatal(err)
	}
	paired := true
	pol := policy.Default()
	pol.AllowEngineProviders, pol.Cerea = &paired, gate
	cfg := backendacp.Config{}
	if err := vibeManifest.prepare(&cfg, home, pol, nil, t.Logf); err != nil {
		t.Fatal(err)
	}
	body, _ := os.ReadFile(path)
	if strings.Contains(string(body), "\"mine\"") {
		t.Errorf("config keeps the user's own model:\n%s", body)
	}
}
