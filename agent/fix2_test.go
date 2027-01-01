package main

// Several agents: what a partial listing still counts and names, what a delete
// forgets, and what holds while an agent is waited for.

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/mockllm"
)

func TestOnlyAnAgentThatCouldNotListKeepsItsChildrenCounted(t *testing.T) {
	r, other := twoAgentRig(t)
	if _, err := spawnElsewhere(r); err != nil {
		t.Fatal(err)
	}
	id, _ := theChild(t, other)
	at := r.mc.agentTools
	marks := at.host.SpawnMarks()
	if got := marks[id].Backend; got != "acp:goose" {
		t.Fatalf("the mark says backend %q", got)
	}
	count := func(failed map[string]bool) int {
		return at.liveSpawnedUnder("caller", marks, map[string]backend.Session{}, false, failed)
	}
	if n := count(map[string]bool{r.cb.ID(): true}); n != 0 {
		t.Errorf("another agent failing to list counted %d", n)
	}
	if n := count(map[string]bool{"acp:goose": true}); n != 1 {
		t.Errorf("its own agent failing to list counted %d", n)
	}
}

func TestSessionListNamesTheUnlistedEngines(t *testing.T) {
	r, other := twoAgentRig(t)
	other.mu.Lock()
	other.failList = true
	other.mu.Unlock()
	list := handle(t, r.mc, "session.list", `{}`).(map[string]any)
	if got, _ := list["unlisted"].([]string); list["complete"] != false || !slices.Equal(got, []string{engineGoose}) {
		t.Errorf("list = %v", list)
	}
	other.mu.Lock()
	other.failList = false
	other.mu.Unlock()
	list = handle(t, r.mc, "session.list", `{}`).(map[string]any)
	if _, there := list["unlisted"]; there {
		t.Errorf("a whole listing names unlisted engines: %v", list)
	}
}

func TestAUsersDeleteForgetsTheSpawnMark(t *testing.T) {
	r, other := twoAgentRig(t)
	if _, err := spawnElsewhere(r); err != nil {
		t.Fatal(err)
	}
	id, _ := theChild(t, other)
	at := r.mc.agentTools
	at.async = func(f func()) { f() } // nothing left writing when the test ends
	// One with spawns of its own keeps it: their chain goes through it.
	other.mu.Lock()
	other.sessions["grandchild"] = backend.Session{ID: "grandchild", SpawnedBy: &backend.SpawnedBy{SessionID: id}}
	other.mu.Unlock()
	at.forgetMark(id)
	if _, ok := at.host.SpawnMarks()[id]; !ok {
		t.Fatal("the mark of a session with spawns was dropped")
	}
	other.mu.Lock()
	delete(other.sessions, "grandchild")
	other.mu.Unlock()
	handle(t, r.mc, "session.delete", `{"sessionId":"`+id+`"}`)
	if _, ok := at.host.SpawnMarks()[id]; ok {
		t.Error("the deleted session still has its mark")
	}
}

func TestAPairingAgentGoneForAWeekIsNotExpected(t *testing.T) {
	h, _ := fakeHost(t, engineGoose, []string{engineOpencode}, nil)
	now := time.Now()
	h.now = func() time.Time { return now }
	h.file.Ran = []string{engineGoose, engineOpencode}
	h.boot(context.Background())
	h.startRest(context.Background()).Wait()
	if !h.missing() {
		t.Fatal("the pairing's agent is not there: the listing is not whole")
	}
	now = now.Add(agentsForgetAfter + time.Hour)
	h.startRest(context.Background()).Wait()
	if h.missing() {
		t.Error("still expected after a week")
	}
	if list := h.list(engineOpencode); len(list) != 2 || list[1].Engine != engineGoose {
		t.Errorf("it is no longer a candidate: %+v", list)
	}
}

// boot does not look for another agent while the default is there.
func TestBootLooksOnlyForTheDefaultWhenItStarts(t *testing.T) {
	h, _ := fakeHost(t, engineVibe, []string{engineVibe}, nil)
	find := h.find
	var looked []string
	h.find = func(engine string) (agentFound, bool) {
		looked = append(looked, engine)
		return find(engine)
	}
	h.boot(context.Background())
	if !slices.Equal(looked, []string{engineVibe}) {
		t.Errorf("looked for %v", looked)
	}
}

func TestAProbeThatHangsIsRememberedForAWhile(t *testing.T) {
	savedTimeout, savedRetry := probeTimeout, probeRetry
	probeTimeout = 500 * time.Millisecond
	t.Cleanup(func() { probeTimeout, probeRetry = savedTimeout, savedRetry })
	dir := t.TempDir()
	runs := filepath.Join(dir, "runs")
	p := script(t, filepath.Join(dir, "opencode"), "echo x >> "+runs+"\nexec sleep 30")
	count := func() int {
		body, _ := os.ReadFile(runs)
		return len(body) / 2
	}
	for range 2 {
		if isAgent(engineOpencode, p) {
			t.Fatal("a program that hangs is no agent")
		}
	}
	if count() != 1 {
		t.Errorf("run %d times, want once", count())
	}
	probeRetry = 0
	isAgent(engineOpencode, p)
	if count() != 2 {
		t.Errorf("a negative answer did not expire: run %d times", count())
	}
}

func TestOpencodeOncePairedKeepsItsStore(t *testing.T) {
	root := t.TempDir()
	state, creds := filepath.Join(root, "state"), filepath.Join(root, "cfg", "credentials.json")
	if opencodeWasPaired(state, creds) {
		t.Fatal("never paired")
	}
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(state, sharedOpencodeMark), "")
	if !opencodeWasPaired(state, creds) {
		t.Error("it ran here as the pairing's")
	}
	os.Remove(filepath.Join(state, sharedOpencodeMark))
	if err := os.MkdirAll(filepath.Dir(creds), 0o700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, defaultOpencodeConfigPath(creds), "{}")
	if !opencodeWasPaired(state, creds) {
		t.Error("enroll wrote its config")
	}
}

func TestTheVersionWarningSurvivesARecovery(t *testing.T) {
	h, backs := fakeHost(t, engineOpencode, []string{engineOpencode}, nil)
	start := h.start
	h.start = func(ctx context.Context, f agentFound) (runningBackend, string, string, error) {
		b, v, _, err := start(ctx, f)
		return b, v, "update it", err
	}
	h.boot(context.Background())
	b := backs[engineOpencode]
	b.unstable = true
	h.checkHealth()
	b.unstable = false
	h.checkHealth()
	if got := h.list(engineOpencode)[0]; got.State != agentReady || got.Detail != "update it" {
		t.Errorf("after the recovery: %+v", got)
	}
}

// fakeACPAgent is the least of an ACP agent: it answers the start and makes a
// session.
func fakeACPAgent() {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 1<<20), 1<<20)
	for in.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(in.Bytes(), &req) != nil || req.ID == nil || req.Method == "" {
			continue
		}
		result := `{}`
		switch req.Method {
		case "initialize":
			result = `{"protocolVersion":1,"agentCapabilities":{}}`
		case "session/new":
			result = `{"sessionId":"s1","modes":{"currentModeId":"approve","availableModes":[{"id":"approve","name":"approve"}]}}`
		}
		fmt.Printf(`{"jsonrpc":"2.0","id":%s,"result":%s}`+"\n", req.ID, result)
	}
}

// A deny added while galopin waits for an agent holds when one is found.
func TestADenyAddedWhileWaitingForAnAgentHolds(t *testing.T) {
	savedLook, savedDirs := agentsLookEvery, userBinDirs
	agentsLookEvery, userBinDirs = 100*time.Millisecond, func() []string { return nil }
	t.Cleanup(func() { agentsLookEvery, userBinDirs = savedLook, savedDirs })
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "config"))
	t.Setenv("PATH", root)
	t.Setenv("GALOPIN_GOOSE_BIN", "")
	mock := httptest.NewServer(mockllm.New())
	t.Cleanup(mock.Close)
	idp := fakeEnrollServer(t)
	state := filepath.Join(root, "state")
	credsPath := filepath.Join(state, "credentials.json")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	if err := runEnroll(enrollArgs(idp.URL, credsPath, "--shim-port", strconv.Itoa(port))); err != nil {
		t.Fatal(err)
	}
	creds, err := loadCredentials(credsPath)
	if err != nil {
		t.Fatal(err)
	}
	creds.Gateway = mock.URL + "/v1"
	if err := saveCredentials(credsPath, creds); err != nil {
		t.Fatal(err)
	}
	cerea := &itCerea{t: t}
	srv := httptest.NewServer(cerea)
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- runAgent(ctx, &runOptions{cerea: srv.URL, credsPath: credsPath, stateDir: state, discover: true})
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	cerea.wait("the hello of a machine with no agent", time.Minute, func(f map[string]any) bool { return f["type"] == "hello" })

	path := filepath.Join(state, policyFileName)
	pol := map[string]any{}
	if body, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(body, &pol); err != nil {
			t.Fatal(err)
		}
	}
	pol["permission"] = map[string]any{"deny": []string{"command"}}
	body, _ := json.Marshal(pol)
	writeFile(t, path, string(body))
	// A goose appears on PATH, whole at once.
	part := script(t, filepath.Join(root, "goose.part"), `case "$*" in
"acp --help") echo "goose ACP agent" ;;
--version) echo `+testedVersion(engineGoose)+` ;;
*) ACPFAKE_AGENT=1 exec '`+os.Args[0]+`' ;;
esac`)
	if err := os.Rename(part, filepath.Join(root, "goose")); err != nil {
		t.Fatal(err)
	}

	cerea.wait("a hello with the agent", time.Minute, func(f map[string]any) bool {
		b, _ := f["backends"].([]any)
		return f["type"] == "hello" && len(b) == 1
	})
	work := t.TempDir()
	ws := cerea.must("workspace.create", map[string]any{"path": work, "title": "w"})["workspace"].(map[string]any)["id"]
	session := cerea.must("session.create", map[string]any{"workspaceId": ws})["session"].(map[string]any)["id"]
	var ceiling any
	for deadline := time.Now().Add(2 * policyPollEvery); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		ceiling = cerea.must("permission.rules", map[string]any{"sessionId": session})["ceiling"]
		if m, _ := ceiling.(map[string]any); m["bash"] == "deny" {
			return
		}
	}
	t.Errorf("the deny does not hold: ceiling = %v", ceiling)
}

// An agent that listings wait for is in agents.list before it was looked at.
func TestAnAwaitedAgentIsListedAsStarting(t *testing.T) {
	h, _ := fakeHost(t, engineOpencode, []string{engineOpencode}, nil)
	h.file.Ran = []string{engineOpencode, engineGoose}
	h.boot(context.Background())
	list := h.list(engineOpencode)
	if len(list) != 2 || list[1].Engine != engineGoose || list[1].State != agentStarting {
		t.Errorf("list = %+v", list)
	}
}

// attachingMidway is an agent during whose listing another one becomes ready.
type attachingMidway struct {
	stoppable
	ready func()
}

func (a attachingMidway) ListSessions(ctx context.Context, dir string) ([]backend.Session, error) {
	a.ready()
	return a.stoppable.ListSessions(ctx, dir)
}

func TestAnAgentAttachedDuringAListingIsStillUnlisted(t *testing.T) {
	r, other := twoAgentRig(t)
	h := r.mc.agents
	h.status[engineGoose].state = agentStarting
	first := attachingMidway{stoppable{r.cb}, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.status[engineGoose].state = agentReady
	}}
	h.status[engineOpencode].back = first
	r.mc.engines = enginesOf(first, otherAgent{other})
	list := handle(t, r.mc, "session.list", `{}`).(map[string]any)
	if got, _ := list["unlisted"].([]string); list["complete"] != false || !slices.Equal(got, []string{engineGoose}) {
		t.Errorf("list = %v", list)
	}
}

func TestAProbeThatTimesOutKillsWhatItStarted(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("reads /proc")
	}
	saved := probeTimeout
	probeTimeout = 500 * time.Millisecond
	t.Cleanup(func() { probeTimeout = saved })
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "pid")
	isAgent(engineOpencode, script(t, filepath.Join(dir, "opencode"), "sleep 30 &\necho $! > "+pidFile+"\nwait"))
	body, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(body)))
	if err != nil {
		t.Fatal(err)
	}
	// Dead, or a zombie nobody has reaped yet.
	running := func() bool {
		stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		return err == nil && !strings.Contains(string(stat), ") Z ")
	}
	for range 100 {
		if !running() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Error("the probe's child is still running")
}
