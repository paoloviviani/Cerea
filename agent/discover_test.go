package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func script(t *testing.T, path, body string) string {
	t.Helper()
	writeFile(t, path, "#!/bin/sh\n"+body+"\n")
	if err := os.Chmod(path, 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// pressly/goose, a database tool, is also "goose": it is neither counted nor run.
func TestAnotherProgramCalledGooseIsNotTheAgent(t *testing.T) {
	saved := userBinDirs
	t.Cleanup(func() { userBinDirs = saved })
	path, other := t.TempDir(), t.TempDir()
	t.Setenv("PATH", path+":/usr/bin:/bin")
	t.Setenv(gooseEnvOverride, "")
	userBinDirs = func() []string { return []string{other} }
	script(t, filepath.Join(path, "goose"), `echo "Usage: goose [OPTIONS] DRIVER DBSTRING COMMAND"`)
	if f, ok := findAgent(engineGoose); ok {
		t.Fatalf("found %v", f.cmd)
	}
	real := script(t, filepath.Join(other, "goose"), `[ "$1 $2" = "acp --help" ] && echo "Run goose as an ACP agent server on stdio"`)
	if f, ok := findAgent(engineGoose); !ok || f.cmd[0] != real || !f.own {
		t.Errorf("found %v %v, want %s", f.cmd, ok, real)
	}
}

// The pairing's agent ran before galopin looked at versions; a discovered one
// that old does not.
func TestAnOldPairedAgentStillRuns(t *testing.T) {
	bin := script(t, filepath.Join(t.TempDir(), "goose"), `echo 1.0.0`)
	f := agentFound{engine: engineGoose, cmd: []string{bin, "acp"}, own: true}
	s := &agentStarter{paired: engineOpencode, credsPath: filepath.Join(t.TempDir(), "c.json")}
	if _, _, detail, err := s.start(context.Background(), f); err == nil || detail == "" {
		t.Errorf("discovered and too old: %q %v", detail, err)
	}
	s.paired = engineGoose
	ran := false
	s.configured = func(context.Context, agentFound) (runningBackend, error) { ran = true; return fakeAgent("goose"), nil }
	_, version, detail, err := s.start(context.Background(), f)
	if err != nil || !ran || version != "1.0.0" || detail == "" {
		t.Errorf("paired and too old: ran=%v %q %q %v", ran, version, detail, err)
	}
}

// With no agent at first, one that appears is started.
func TestWaitFirstPicksUpALaterInstall(t *testing.T) {
	saved := agentsLookEvery
	agentsLookEvery = 10 * time.Millisecond
	t.Cleanup(func() { agentsLookEvery = saved })
	h, _ := fakeHost(t, engineOpencode, nil, nil)
	if h.boot(context.Background()) != nil {
		t.Fatal("something started")
	}
	var installed atomic.Bool
	h.find = func(engine string) (agentFound, bool) {
		ok := installed.Load() && engine == engineOpencode
		return agentFound{engine: engine, cmd: []string{engine}}, ok
	}
	time.AfterFunc(50*time.Millisecond, func() { installed.Store(true) })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if b := h.waitFirst(ctx, ctx); b == nil || b.ID() != engineOpencode {
		t.Fatalf("waitFirst = %v", b)
	}
}

// A discovered goose never gets the user's store; one linked by an earlier
// pairing keeps it; one with a store of its own keeps that, paired or not.
func TestGooseSessionStores(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	t.Setenv("GOOSE_PATH_ROOT", "")
	own := t.TempDir()
	if err := keepOwnGooseSessions(own); err != nil {
		t.Fatal(err)
	}
	if err := linkGooseSessions(own); err != nil { // paired with it later
		t.Fatal(err)
	}
	if fi, err := os.Lstat(filepath.Join(own, "data", "sessions")); err != nil || !fi.IsDir() {
		t.Errorf("own store: %v %v", fi, err)
	}
	if _, err := os.Stat(filepath.Join(home, "data", "goose")); err == nil {
		t.Error("the user's store was made")
	}
	shared := t.TempDir()
	if err := os.MkdirAll(filepath.Join(shared, "data"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := linkGooseSessions(shared); err != nil {
		t.Fatal(err)
	}
	if err := keepOwnGooseSessions(shared); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Readlink(filepath.Join(shared, "data", "sessions")); err != nil {
		t.Errorf("an earlier pairing's link was not kept: %v", err)
	}
}

func TestOpencodeDatabase(t *testing.T) {
	state := t.TempDir()
	if got := opencodeDB(state, false); got != "" {
		t.Errorf("the pairing's opencode: %q, want the user's", got)
	}
	path := opencodeDB(state, true)
	writeFile(t, path, "")
	if got := opencodeDB(state, false); got != path {
		t.Errorf("after it has one: %q, want %q", got, path)
	}
}

// An agent that keeps dying leaves what is offered, and comes back once it stays up.
func TestAnAgentThatKeepsDyingIsNotOffered(t *testing.T) {
	h, backs := fakeHost(t, engineOpencode, []string{engineOpencode, engineVibe}, nil)
	h.boot(context.Background())
	h.startRest(context.Background()).Wait()
	changes := 0
	h.changed = func() { changes++ }
	vibe := backs[engineVibe]
	vibe.unstable = true
	h.checkHealth()
	list := h.list(engineOpencode)
	if list[1].State != agentFailed || list[1].Detail == "" || h.offered(vibe) || !h.missing() || h.rank(vibe) <= h.rank(backs[engineOpencode]) {
		t.Errorf("dying: %+v", list[1])
	}
	vibe.unstable = false
	h.checkHealth()
	if !h.offered(vibe) || h.missing() || changes != 2 {
		t.Errorf("recovered: offered=%v missing=%v changes=%d", h.offered(vibe), h.missing(), changes)
	}
}

// No first config without models: the agent is failed and tried again.
func TestNoConfigWithoutModels(t *testing.T) {
	gateway := httptest.NewServer(http.NotFoundHandler())
	defer gateway.Close()
	creds := credentials{Gateway: gateway.URL + "/v1", ShimPort: 1, ShimSecret: "s", AccessToken: "t", RefreshToken: "r", ExpiresIn: 3600, ObtainedAt: time.Now().Unix()}
	path := filepath.Join(t.TempDir(), "credentials.json")
	if err := saveCredentials(path, &creds); err != nil {
		t.Fatal(err)
	}
	s := &agentStarter{creds: creds, credsPath: path, sh: newShim(&creds, path, statusPathFor(path), 1), paired: engineOpencode}
	for _, engine := range []string{engineVibe, engineGoose} {
		if err := s.writeEngineConfig(context.Background(), engine); !errors.Is(err, errNoModels) {
			t.Errorf("%s: %v", engine, err)
		}
		if _, err := os.Stat(agentConfigFor(engine, path)); err == nil {
			t.Errorf("%s: a config was written", engine)
		}
	}
	if err := s.writeOpencodeConfig(context.Background(), agentOpencodeConfigFor(path)); !errors.Is(err, errNoModels) {
		t.Errorf("opencode: %v", err)
	}
}

// A computer with one agent only (a container, an explicit flag) that does not
// start says so in agents.list, in the same shape as one with several.
func TestTheOnlyAgentThatDoesNotStartIsListedAsFailed(t *testing.T) {
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "config"))
	idp := fakeEnrollServer(t)
	state := filepath.Join(root, "state")
	credsPath := filepath.Join(state, "credentials.json")
	if err := runEnroll(enrollArgs(idp.URL, credsPath)); err != nil {
		t.Fatal(err)
	}
	cerea := &itCerea{t: t}
	srv := httptest.NewServer(cerea)
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- runAgent(ctx, &runOptions{cerea: srv.URL, credsPath: credsPath, stateDir: state, noRefreshModels: true,
			backendKind: "opencode", opencodeBin: filepath.Join(root, "no-such-opencode")})
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	cerea.wait("a hello", time.Minute, func(f map[string]any) bool { return f["type"] == "hello" })
	list, _ := cerea.must("agents.list", map[string]any{})["agents"].([]any)
	if len(list) != 1 {
		t.Fatalf("agents = %v", list)
	}
	a := list[0].(map[string]any)
	if a["engine"] != engineOpencode || a["state"] != agentFailed || a["detail"] == "" {
		t.Errorf("agent = %v", a)
	}
}

// FORCE_COLOR makes opencode colour its version, even into a pipe.
func TestVersionIsReadWithoutItsColours(t *testing.T) {
	bin := script(t, filepath.Join(t.TempDir(), "opencode"),
		`printf '\033[1mopencode\033[0m \033[2mv\033[0m\033[1m2.6.0\033[0m\n'`)
	got := ownVersion(context.Background(), agentFound{engine: engineOpencode, cmd: []string{bin}}, filepath.Join(t.TempDir(), "credentials.json"))
	if got != "v2.6.0" {
		t.Errorf("ownVersion = %q", got)
	}
	if got := opencodeVersion(bin); got != "2.6.0" {
		t.Errorf("opencodeVersion = %q", got)
	}
}
