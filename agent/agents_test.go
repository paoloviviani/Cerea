package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/link"
	"galopin/internal/policy"
)

// agentFake is one running agent: its id, the sessions it holds, its models.
type agentFake struct {
	unstable bool
	fakeBackend
	id      string
	listing []backend.Session
	listErr error
	models  []backend.Model
	created []string
	stopped bool
}

func (f *agentFake) Unstable() bool { return f.unstable }
func (f *agentFake) ID() string     { return f.id }
func (f *agentFake) Stop() error {
	f.stopped = true
	return nil
}
func (f *agentFake) ListSessions(context.Context, string) ([]backend.Session, error) {
	return f.listing, f.listErr
}
func (f *agentFake) Subscribe(context.Context) (<-chan backend.BackendEvent, error) {
	return make(chan backend.BackendEvent), nil
}
func (f *agentFake) Models(context.Context, string) ([]backend.Model, error) { return f.models, nil }
func (f *agentFake) CreateSession(_ context.Context, _ string, o backend.CreateSessionOptions) (backend.Session, error) {
	f.created = append(f.created, o.ModelID)
	return backend.Session{ID: "new-" + f.id, Backend: f.id, Status: backend.StatusIdle}, nil
}

func fakeAgent(id string) *agentFake {
	return &agentFake{id: id, listing: []backend.Session{{ID: "ses-" + id, Backend: id}},
		models: []backend.Model{{ID: "pystino/" + id, Label: id, ProviderID: policy.GatewayProviderID}}}
}

// fakeHost is an agent host whose agents are found and started from maps.
func fakeHost(t *testing.T, paired string, found []string, fail map[string]error) (*agentHost, map[string]*agentFake) {
	t.Helper()
	h := newAgentHost(t.TempDir(), paired)
	h.discovering = true
	h.logf = t.Logf
	backs := map[string]*agentFake{}
	var mu sync.Mutex // agents after the default start in parallel
	h.find = func(engine string) (agentFound, bool) {
		return agentFound{engine: engine, cmd: []string{engine}}, slices.Contains(found, engine)
	}
	h.start = func(_ context.Context, f agentFound) (runningBackend, string, string, error) {
		if err := fail[f.engine]; err != nil {
			return nil, "", "", err
		}
		mu.Lock()
		defer mu.Unlock()
		backs[f.engine] = fakeAgent(f.engine)
		return backs[f.engine], "1.0.0", "", nil
	}
	return h, backs
}

func TestAgentBootStartsThePairedAgentThenTheRest(t *testing.T) {
	h, backs := fakeHost(t, engineVibe, []string{engineOpencode, engineVibe, engineGoose}, nil)
	first := h.boot(context.Background())
	if first == nil || first.ID() != engineVibe || len(backs) != 1 {
		t.Fatalf("boot started %v (%d agents), want the paired one alone", first, len(backs))
	}
	h.startRest(context.Background()).Wait()
	if len(backs) != 3 {
		t.Fatalf("started %d agents, want 3", len(backs))
	}
	h.stop()
	for engine, b := range backs {
		if !b.stopped {
			t.Errorf("%s was not stopped", engine)
		}
	}
}

func TestAgentBootFallsBackWhenTheDefaultFails(t *testing.T) {
	h, _ := fakeHost(t, engineGoose, []string{engineVibe, engineGoose}, map[string]error{engineGoose: errors.New("boom")})
	first := h.boot(context.Background())
	if first == nil || first.ID() != engineVibe {
		t.Fatalf("boot = %v, want vibe", first)
	}
	// The pairing's agent is down: a listing without it is not the whole of them.
	if !h.missing() {
		t.Error("missing() = false with the pairing's agent failed")
	}
	list := h.list(engineVibe)
	if len(list) != 2 || list[1].Engine != engineGoose || list[1].State != agentFailed || list[1].Detail == "" || !list[0].Default {
		t.Errorf("list = %+v", list)
	}
}

func TestAgentThatNeverRanDoesNotMakeListingsIncomplete(t *testing.T) {
	h, _ := fakeHost(t, engineOpencode, []string{engineOpencode, engineGoose}, map[string]error{engineGoose: errors.New("too old")})
	h.boot(context.Background())
	h.startRest(context.Background()).Wait()
	if h.missing() {
		t.Error("an agent that never ran here has no sessions to lose")
	}
}

func TestAPairingAgentThatIsNotInstalledIsListedAsFailed(t *testing.T) {
	h, _ := fakeHost(t, engineGoose, []string{engineOpencode}, nil)
	if first := h.boot(context.Background()); first == nil || first.ID() != engineOpencode {
		t.Fatalf("boot = %v", first)
	}
	list := h.list(engineOpencode)
	if len(list) != 2 || list[1].Engine != engineGoose || list[1].State != agentFailed || !strings.Contains(list[1].Detail, "not installed") {
		t.Errorf("list = %+v", list)
	}
}

func TestAFailedAgentIsRetriedAtMostEveryTenMinutes(t *testing.T) {
	fail := map[string]error{engineGoose: errors.New("boom")}
	h, backs := fakeHost(t, engineOpencode, []string{engineOpencode, engineGoose}, fail)
	now := time.Unix(1000, 0)
	h.now = func() time.Time { return now }
	h.boot(context.Background())
	h.startRest(context.Background()).Wait()
	delete(fail, engineGoose)
	now = now.Add(agentsRetryEvery - time.Second)
	h.startRest(context.Background()).Wait()
	if backs[engineGoose] != nil {
		t.Fatal("retried within ten minutes")
	}
	now = now.Add(time.Second)
	h.startRest(context.Background()).Wait()
	if backs[engineGoose] == nil {
		t.Fatal("not retried after ten minutes")
	}
}

func TestAgentDefaultIsTheUsersChoiceAndIsKept(t *testing.T) {
	h, _ := fakeHost(t, engineOpencode, []string{engineOpencode, engineVibe}, map[string]error{engineGoose: errors.New("x")})
	h.boot(context.Background())
	h.startRest(context.Background()).Wait()
	for _, engine := range []string{engineGoose, "nothing"} {
		if ready, _ := h.setDefault(engine); ready {
			t.Errorf("setDefault(%q) accepted an agent that is not ready", engine)
		}
	}
	if ready, err := h.setDefault(engineVibe); !ready || err != nil {
		t.Fatalf("setDefault(vibe) = %v, %v", ready, err)
	}
	again := newAgentHost(filepath.Dir(h.path), engineOpencode)
	if again.preferred() != engineVibe {
		t.Errorf("preferred = %q after a restart", again.preferred())
	}
	body, _ := os.ReadFile(h.path)
	if !strings.Contains(string(body), `"default":"vibe"`) {
		t.Errorf("agents.json = %s", body)
	}
}

// agentsMachine is a machine built as run builds it: the default agent first,
// the other one wired when it becomes ready.
func agentsMachine(t *testing.T) (*machine, *agentFake, *agentFake, string) {
	t.Helper()
	h, backs := fakeHost(t, engineOpencode, []string{engineOpencode, engineVibe}, nil)
	first := h.boot(context.Background())
	mc := newTestMachine(t, first)
	mc.agents = h
	dir := t.TempDir()
	w, err := mc.workspaces.Create("ws", dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := mc.mat.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	h.attach = mc.attach
	h.startRest(context.Background()).Wait()
	return mc, backs[engineOpencode], backs[engineVibe], w.ID
}

func handle(t *testing.T, mc *machine, op, args string) any {
	t.Helper()
	res, operr := mc.Handle(context.Background(), op, json.RawMessage(args))
	if operr != nil {
		t.Fatalf("%s: %+v", op, operr)
	}
	return res
}

func TestOpsReachTheAgentTheyName(t *testing.T) {
	mc, oc, vibe, ws := agentsMachine(t)

	h := mc.hello(policy.Default())
	if got := []string{h.Backends[0].Engine, h.Backends[1].Engine}; !slices.Equal(got, []string{"opencode", "vibe"}) {
		t.Errorf("hello engines = %v", got)
	}
	if !h.Machine.Capabilities["agents"] {
		t.Error("hello lacks the agents capability")
	}

	// A late agent's sessions were learned when it was wired.
	if got := mc.backFor("ses-vibe"); got != backend.Backend(vibe) {
		t.Errorf("ses-vibe belongs to %v", got.ID())
	}
	list := handle(t, mc, "session.list", `{"workspaceId":"`+ws+`"}`).(map[string]any)
	if n := len(list["sessions"].([]backend.Session)); n != 2 || list["complete"] == false {
		t.Errorf("listing = %d sessions, complete %v", n, list["complete"])
	}

	models := handle(t, mc, "backend.models", `{"backend":"vibe"}`).(map[string]any)["models"].([]backend.Model)
	if len(models) != 1 || models[0].ID != "pystino/vibe" {
		t.Errorf("models of vibe = %+v", models)
	}
	handle(t, mc, "session.create", `{"workspaceId":"`+ws+`","backend":"vibe"}`)
	handle(t, mc, "session.create", `{"workspaceId":"`+ws+`"}`)
	if len(vibe.created) != 1 || len(oc.created) != 1 {
		t.Errorf("created: vibe %d, opencode %d", len(vibe.created), len(oc.created))
	}
	for _, op := range []string{"session.create", "backend.models", "backend.modes", "backend.commands"} {
		_, operr := mc.Handle(context.Background(), op, json.RawMessage(`{"workspaceId":"`+ws+`","backend":"acp:none"}`))
		if operr == nil || operr.Code != "not_found" {
			t.Errorf("%s with an unknown backend = %+v", op, operr)
		}
	}

	res := handle(t, mc, "agents.setDefault", `{"engine":"vibe"}`)
	if _, ok := res.(link.AfterAnswer); !ok {
		t.Error("the answer asks for no reconnect")
	}
	if h := mc.hello(policy.Default()); h.Backends[0].Engine != "vibe" {
		t.Errorf("hello is led by %q after vibe was made default", h.Backends[0].Engine)
	}
	agents := handle(t, mc, "agents.list", `{}`).(agentsAnswer).Agents
	if len(agents) != 2 || agents[0].Default || !agents[1].Default || agents[1].Backend != "vibe" {
		t.Errorf("agents = %+v", agents)
	}
	_, operr := mc.Handle(context.Background(), "agents.setDefault", json.RawMessage(`{"engine":"goose"}`))
	if operr == nil || operr.Code != "invalid" {
		t.Errorf("setDefault of an absent agent = %+v", operr)
	}
}

func TestOneAgentFailingToListKeepsTheOthers(t *testing.T) {
	mc, oc, _, ws := agentsMachine(t)
	oc.listErr, oc.listing = errors.New("down"), nil
	list := handle(t, mc, "session.list", `{"workspaceId":"`+ws+`"}`).(map[string]any)
	got := list["sessions"].([]backend.Session)
	if len(got) != 1 || got[0].ID != "ses-vibe" || list["complete"] != false {
		t.Errorf("listing = %+v, complete %v", got, list["complete"])
	}
}

func TestNamingWhatToRunTurnsDiscoveryOff(t *testing.T) {
	for _, args := range [][]string{{"--backend", "goose"}, {"--acp-command", "x acp"}, {"--opencode-bin", "opencode"}, {"--no-shim"}, {"--connectors-only"}, {}} {
		fs := flagSetWithHelp("run", runUsage)
		var opts runOptions
		fs.StringVar(&opts.backendKind, "backend", "", "")
		fs.String("acp-command", "opencode acp", "")
		fs.String("opencode-bin", "opencode", "")
		fs.BoolVar(&opts.noShim, "no-shim", false, "")
		fs.BoolVar(&opts.connectorsOnly, "connectors-only", false, "")
		if err := fs.Parse(args); err != nil {
			t.Fatal(err)
		}
		if got := looksForAgents(fs, &opts); got != (len(args) == 0) {
			t.Errorf("%v: looks for agents = %v", args, got)
		}
	}
}

func TestJudgeVersion(t *testing.T) {
	for _, c := range []struct {
		have   string
		ok     bool
		detail string
	}{
		{"2.6.0", true, ""},
		{"v2.6.0", true, ""},
		{"2.6.1", true, "newer than"},
		{"3.0.0", true, "newer than"},
		{"2.5.9", false, "2.6 or later is needed"},
		{"1.63.0", false, "2.6 or later is needed"},
		{"", false, "did not say"},
		{"dev", false, "did not say"},
	} {
		ok, detail := judgeVersion(engineOpencode, c.have, "2.6.0")
		if ok != c.ok || (c.detail == "") != (detail == "") || !strings.Contains(detail, c.detail) {
			t.Errorf("judgeVersion(%q) = %v, %q", c.have, ok, detail)
		}
	}
}

func TestFindAgentOrder(t *testing.T) {
	onPath, usual := t.TempDir(), t.TempDir()
	saved := userBinDirs
	userBinDirs = func() []string { return []string{usual} }
	t.Cleanup(func() { userBinDirs = saved })
	t.Setenv("PATH", onPath)
	t.Setenv(gooseEnvOverride, "")
	put := func(dir, name string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\necho opencode, Mistral Vibe, an ACP agent\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	if _, ok := findAgent(engineGoose); ok {
		t.Fatal("found a goose that is nowhere")
	}
	inUsual := put(usual, "goose")
	if f, ok := findAgent(engineGoose); !ok || !f.own || !slices.Equal(f.cmd, []string{inUsual, "acp"}) {
		t.Errorf("in a usual folder: %+v", f)
	}
	first := put(onPath, "goose")
	if f, _ := findAgent(engineGoose); f.cmd[0] != first {
		t.Errorf("PATH comes first: %+v", f)
	}
	vibe := put(onPath, "vibe-acp")
	if f, ok := findAgent(engineVibe); !ok || !slices.Equal(f.cmd, []string{vibe}) {
		t.Errorf("vibe: %+v", f)
	}
	t.Setenv(gooseEnvOverride, "/somewhere/goose")
	if f, _ := findAgent(engineGoose); f.own || f.cmd[0] != "/somewhere/goose" {
		t.Errorf("the override wins: %+v", f)
	}
}

// A user's own install that is too old is not started, and one newer than tested
// runs and says so.
func TestAUsersOwnInstallIsHeldToTheTestedVersion(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "goose")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho ' 1.2.0'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	s := &agentStarter{credsPath: filepath.Join(dir, "credentials.json")}
	_, version, detail, err := s.start(context.Background(), agentFound{engine: engineGoose, cmd: []string{bin, "acp"}, own: true})
	if err == nil || version != "1.2.0" || !strings.Contains(detail, "or later is needed") {
		t.Errorf("start = version %q, detail %q, err %v", version, detail, err)
	}
}

// The paired agent is used however old, and the detail does not read as a refusal.
func TestAPairedAgentTooOldIsSaidToBeUsed(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "opencode")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho 2.4.3\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	s := &agentStarter{credsPath: filepath.Join(dir, "credentials.json"), paired: engineOpencode,
		configured: func(context.Context, agentFound) (runningBackend, error) {
			return &fxRunningBackend{&fxStubBackend{}}, nil
		}}
	_, _, detail, err := s.start(context.Background(), agentFound{engine: engineOpencode, cmd: []string{bin}, own: true})
	want := "opencode 2.4.3 is older than galopin was tested with (" + testedVersion(engineOpencode) + "). It is used, but update it."
	if err != nil || detail != want {
		t.Errorf("detail = %q, %v", detail, err)
	}
}

func TestAgentOpencodeConfigPinsTheGatewayAndIsProtected(t *testing.T) {
	dir := t.TempDir()
	creds := &credentials{ShimPort: 1234, ShimSecret: "s"}
	credsPath := filepath.Join(dir, "credentials.json")
	path := agentOpencodeConfigFor(credsPath)
	if err := writeAgentOpencodeConfig(path, creds, nil, policy.Default()); err != nil {
		t.Fatal(err)
	}
	var cfg opencodeConfig
	body, _ := os.ReadFile(path)
	if err := json.Unmarshal(body, &cfg); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(cfg.EnabledProviders, []string{"pystino"}) || len(cfg.Permission) == 0 {
		t.Errorf("config = %s", body)
	}
	protect := diffProtect(machineProtected(t.TempDir(), t.TempDir(), credsPath, ""))
	if !protect(t.TempDir(), path) {
		t.Errorf("%s is readable by a session", path)
	}
	if !slices.Contains(ownPaths(t.TempDir(), credsPath, ""), path) {
		t.Errorf("%s is not among galopin's own paths", path)
	}
}

// The delegation skill goes into galopin's own home of each agent, and out of it
// when the agent has not got the tools.
func TestDelegationSkillPerAgent(t *testing.T) {
	credsPath := filepath.Join(t.TempDir(), "credentials.json")
	for engine, path := range map[string]string{
		engineVibe:  filepath.Join(vibeHomeFor(credsPath), "skills", "delegation", "SKILL.md"),
		engineGoose: filepath.Join(gooseRootFor(credsPath), "config", "skills", "delegation", "SKILL.md"),
	} {
		if !delegationSkillFor(engine, credsPath, true) {
			t.Errorf("%s: not installed", engine)
		}
		body, err := os.ReadFile(path)
		if err != nil || !strings.HasPrefix(string(body), "---\nname: delegation\ndescription: ") {
			t.Errorf("%s: %s: %v", engine, path, err)
		}
		if delegationSkillFor(engine, credsPath, false) {
			t.Errorf("%s: reported with the tools off", engine)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("%s: the skill stays with the tools off (%v)", engine, err)
		}
	}
	if !delegationSkillFor(engineOpencode, credsPath, true) || delegationSkillFor(engineOpencode, credsPath, false) {
		t.Error("opencode's skill follows its tools")
	}
}

// A restart that fails leaves a stopped process behind: it is not offered, and
// it is tried again, without looking for the program where none is looked for.
func TestAFailedRestartIsNotOfferedAndIsRetried(t *testing.T) {
	ctx := context.Background()
	h := newAgentHost(t.TempDir(), engineOpencode)
	h.logf = t.Logf
	now := time.Now()
	h.now = func() time.Time { return now }
	old := fakeAgent(engineOpencode)
	var next *agentFake
	h.pairedOnly(func(context.Context) (runningBackend, error) {
		if next == nil {
			return nil, errors.New("boom")
		}
		return next, nil
	})
	h.adopt(engineOpencode, old)
	h.restartAll(ctx, true)
	h.starting.Wait()
	if !old.stopped || h.offered(old) || h.rank(old) < len(agentOrder) || h.engineOf(old) != engineOpencode {
		t.Fatalf("the stopped backend: stopped %v, offered %v", old.stopped, h.offered(old))
	}
	now = now.Add(agentsRetryEvery)
	h.startRest(ctx).Wait()
	if h.offered(old) {
		t.Fatal("offered after a second failure")
	}
	next = fakeAgent(engineOpencode)
	now = now.Add(agentsRetryEvery)
	h.startRest(ctx).Wait()
	if b, _ := h.backendOf(engineOpencode); b != next || !h.offered(next) {
		t.Fatalf("not retried: %+v", h.status[engineOpencode])
	}
}

// Changing the setup of an agent that keeps dying ends the process it had.
func TestChangingTheSetupOfAnUnstableAgentStopsIt(t *testing.T) {
	ctx := context.Background()
	allowed, known := true, true
	h, backs, _ := ownHost(t, engineOpencode, []string{engineOpencode}, &allowed, &known)
	h.boot(ctx)
	old := backs[engineOpencode]
	old.unstable = true
	h.checkHealth()
	then, err := h.changeSetup(ctx, engineOpencode, setupOwn)
	if err != nil || then == nil {
		t.Fatal(err)
	}
	then()
	h.starting.Wait()
	if !old.stopped {
		t.Fatal("the old process still runs")
	}
	if b, _ := h.backendOf(engineOpencode); b == nil || b == old {
		t.Fatalf("not started again: %+v", h.status[engineOpencode])
	}
}

// On the user's own setup an agent but opencode reads none of galopin's skills,
// so none is written for it or reported.
func TestNoSkillOnTheUsersOwnSetupButOpencodes(t *testing.T) {
	ctx := context.Background()
	for engine, want := range map[string]bool{engineOpencode: true, engineVibe: false, engineGoose: false} {
		allowed, known := true, true
		h, _, _ := ownHost(t, engine, []string{engine}, &allowed, &known)
		h.skill = func(string, runningBackend) bool { return true }
		h.boot(ctx)
		then, err := h.changeSetup(ctx, engine, setupOwn)
		if err != nil || then == nil {
			t.Fatal(engine, err)
		}
		then()
		h.starting.Wait()
		if got := h.list(engine)[0]; got.Setup != setupOwn || got.Skill != want {
			t.Errorf("%s: %+v, want skill %v", engine, got, want)
		}
	}
}

// An agent that has to be downloaded first does not hold the computer offline:
// bootNow leaves it, and waiting for a first agent starts it at once.
func TestAgentBootNowLeavesADownloadForLater(t *testing.T) {
	h, backs := fakeHost(t, engineOpencode, []string{engineClaude}, nil)
	h.later = func(engine string) bool { return engine == engineClaude }
	if b := h.bootNow(context.Background()); b != nil || len(backs) != 0 {
		t.Fatalf("bootNow started %v", b)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if b := h.waitFirst(ctx, context.Background()); b == nil || b.ID() != engineClaude {
		t.Fatalf("waitFirst = %v", b)
	}
}
