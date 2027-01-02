package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func goldenModels() []gatewayModel {
	return []gatewayModel{
		{ID: "b", Kind: "chat", ContextWindow: 5000, DisplayName: `B "x"`, InputModalities: []string{"image"}, SupportedFeatures: []string{"reasoning"}},
		{ID: "a", ContextWindow: 0},
		{ID: "emb", Kind: "embedding"},
	}
}

// The templates must render what the hand-written renderers did before C314 (the
// goldens were captured from them, byte for byte).
func TestEngineManifestGoldenFiles(t *testing.T) {
	gm := goldenModels()
	p1, _ := gooseProviderJSON("127.0.0.1:1234", "sec<&>", gooseModels(gm), true)
	p2, _ := gooseProviderJSON("127.0.0.1:1234", "sec", nil, false)
	for name, got := range map[string]string{
		"g1.json.golden": string(p1),
		"g2.json.golden": string(p2),
		"g3.yaml":        gooseEngineConfigYAML("a"),
		"v1.toml":        vibeConfigTOML("127.0.0.1:1234", "sec", vibeModels(gm)),
		"v2.toml":        vibeConfigTOML("127.0.0.1:1234", "sec", nil),
	} {
		want, err := os.ReadFile(filepath.Join("testdata", "engines", name))
		if err != nil {
			t.Fatal(err)
		}
		if got != string(want) {
			t.Errorf("%s differs from its golden:\n%s", name, got)
		}
	}
}

func TestEngineManifestsLoaded(t *testing.T) {
	for _, id := range []string{"claude", "goose", "vibe"} {
		if manifestEngine(id) == nil {
			t.Errorf("%s manifest not loaded: %v", id, engineRejected[id])
		}
	}
	if err := engineRefusal("nothing"); err == nil {
		t.Error("an engine with no manifest must be refused")
	}
	if got := strings.Join(manifestEngineIDs(), ","); got != "claude,goose,vibe" {
		t.Errorf("offered engines = %s", got)
	}
}

func okManifest() engineManifest {
	return engineManifest{
		ID: "x", DisplayName: "X", Pin: "goose", HomeDir: "x",
		Binary: engineBinary{InstallDir: "galopin-x", Path: "x", OverrideEnv: "GALOPIN_X_BIN"},
		Wiring: engineWiring{Type: wiringEnv, Env: map[string]string{"A": "{proxy_url}"}},
		Modes:  engineModes{Safe: "ask", Hidden: []string{"yolo"}},
	}
}

func TestEngineManifestValidation(t *testing.T) {
	good := okManifest()
	if err := good.validate(); err != nil {
		t.Fatalf("a sound manifest: %v", err)
	}
	cases := map[string]func(*engineManifest){
		"no always-ask mode":      func(m *engineManifest) { m.Modes.Safe = "" },
		"safe mode hidden":        func(m *engineManifest) { m.Modes.Hidden = []string{"ask"} },
		"unpinned":                func(m *engineManifest) { m.Pin = "nope" },
		"unknown wiring":          func(m *engineManifest) { m.Wiring.Type = "magic" },
		"env wiring sets nothing": func(m *engineManifest) { m.Wiring.Env = nil },
		"binary escapes install":  func(m *engineManifest) { m.Binary.Path = "../x" },
		"absolute binary":         func(m *engineManifest) { m.Binary.Path = "/bin/sh" },
		"unknown extension":       func(m *engineManifest) { m.Extensions = []string{"shell"} },
		"unknown model source":    func(m *engineManifest) { m.ModelSource = "x" },
	}
	for name, mut := range cases {
		m := okManifest()
		mut(&m)
		if err := m.validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// Wiring none validates (it is refused at use, with its reason) but needs the reason.
	m := okManifest()
	m.Wiring = engineWiring{Type: wiringNone}
	if err := m.validate(); err == nil {
		t.Error("wiring none without a reason accepted")
	}
	m.Wiring.Reason = "no base URL setting"
	if err := m.validate(); err != nil {
		t.Errorf("wiring none with a reason: %v", err)
	}
}

func TestEngineWiringNoneIsRefused(t *testing.T) {
	m := okManifest()
	m.Wiring = engineWiring{Type: wiringNone, Reason: "cannot be redirected"}
	engineManifests["x"] = &m
	defer delete(engineManifests, "x")
	err := engineRefusal("x")
	if err == nil || !strings.Contains(err.Error(), "cannot be redirected") {
		t.Errorf("refusal = %v", err)
	}
	if got := strings.Join(manifestEngineIDs(), ","); strings.Contains(got, "x") {
		t.Errorf("a refused engine is offered: %s", got)
	}
}

func TestEngineEnvWiring(t *testing.T) {
	m := okManifest()
	m.Env = engineEnvSpec{StripPrefixes: []string{"ANTHROPIC_"}, Set: map[string]string{"HOME_IS": "{home}"}, LoopbackNoProxy: true}
	m.Wiring.Env = map[string]string{"URL": "{proxy_url}", "TOKEN": "{proxy_token}", "MODE": "{safe_mode}"}
	env, err := m.wiringEnv([]string{"PATH=/bin", "ANTHROPIC_API_KEY=leak", "NO_PROXY=corp"}, &credentials{ShimPort: 4242, ShimSecret: "tok"})
	if err != nil {
		t.Fatal(err)
	}
	joined := "\n" + strings.Join(env, "\n") + "\n"
	for _, want := range []string{"\nPATH=/bin\n", "\nURL=http://127.0.0.1:4242\n", "\nTOKEN=tok\n", "\nMODE=ask\n", "\nNO_PROXY=corp,127.0.0.1,localhost\n"} {
		if !strings.Contains(joined, want) {
			t.Errorf("environment lacks %q:\n%s", want, joined)
		}
	}
	if strings.Contains(joined, "leak") {
		t.Error("an inherited provider key survived")
	}
	if _, err := m.wiringEnv(nil, &credentials{}); err == nil {
		t.Error("no proxy recorded: want an error")
	}
}

func TestEngineEnvironStripsAndSets(t *testing.T) {
	env := gooseEnv("/h", []string{"GOOSE_PROVIDER=evil", "OPENAI_API_KEY=k", "KEEP=1"})
	j := "\n" + strings.Join(env, "\n") + "\n"
	for _, bad := range []string{"evil", "OPENAI_API_KEY"} {
		if strings.Contains(j, bad) {
			t.Errorf("%s survived", bad)
		}
	}
	for _, want := range []string{"\nKEEP=1\n", "\nGOOSE_PATH_ROOT=/h\n", "\nGOOSE_MODE=approve\n", "\nGOOSE_PROVIDER=galopin\n"} {
		if !strings.Contains(j, want) {
			t.Errorf("missing %q", want)
		}
	}
}
