package main

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"galopin/internal/mockllm"
)

// A computer paired with an earlier galopin (GALOPIN_PREV_BIN, 0.108.0), upgraded
// in place: the same pairing and sessions, each still asking, and what was turned
// off still off. Real opencode, goose and Vibe, the real earlier program.
func TestUpgradeOfAPairedComputerIT(t *testing.T) {
	prev := os.Getenv("GALOPIN_PREV_BIN")
	if os.Getenv("GALOPIN_AGENTS_IT") != "1" || prev == "" {
		t.Skip("set GALOPIN_AGENTS_IT=1 and GALOPIN_PREV_BIN to run")
	}
	if _, err := exec.LookPath("opencode"); err != nil || os.Getenv(gooseEnvOverride) == "" || os.Getenv("GALOPIN_VIBE_BIN") == "" {
		t.Skip("needs opencode on PATH, " + gooseEnvOverride + " and GALOPIN_VIBE_BIN")
	}
	now := filepath.Join(t.TempDir(), "galopin")
	if out, err := exec.Command("go", "build", "-o", now, ".").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	tmp := itTmpDir(t)
	for _, engine := range []string{engineOpencode, engineGoose, engineVibe} {
		t.Run(engine, func(t *testing.T) {
			t.Parallel()
			upgradeOne(t, prev, now, tmp, engine)
		})
	}
}

func upgradeOne(t *testing.T, prev, now, tmp, engine string) {
	root := vibeTempDir(t)
	env := []string{"PATH=" + os.Getenv("PATH"), "TMPDIR=" + tmp,
		"GALOPIN_GOOSE_BIN=" + os.Getenv(gooseEnvOverride), "GALOPIN_VIBE_BIN=" + os.Getenv("GALOPIN_VIBE_BIN")}
	for name, dir := range map[string]string{"HOME": "home", "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data",
		"XDG_CACHE_HOME": "cache", "XDG_STATE_HOME": "xstate"} {
		p := filepath.Join(root, dir)
		if err := os.MkdirAll(p, 0o700); err != nil {
			t.Fatal(err)
		}
		env = append(env, name+"="+p)
	}
	mock := httptest.NewServer(mockllm.New())
	t.Cleanup(mock.Close)
	idp := fakeEnrollServer(t)
	state := filepath.Join(root, "state")
	credsPath := filepath.Join(state, "credentials.json")
	work := filepath.Join(root, "work")
	if err := os.MkdirAll(work, 0o700); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()

	args := append([]string{"enroll"}, enrollArgs(idp.URL, credsPath, "--engine", engine, "--shim-port", strconv.Itoa(port), "--no-terminal")...)
	enroll := exec.Command(prev, args...)
	enroll.Env, enroll.Dir = env, root
	if out, err := enroll.CombinedOutput(); err != nil {
		t.Fatalf("pairing: %v: %s", err, out)
	}
	creds, err := loadCredentials(credsPath)
	if err != nil {
		t.Fatal(err)
	}
	creds.Gateway = mock.URL + "/v1"
	if err := saveCredentials(credsPath, creds); err != nil {
		t.Fatal(err)
	}

	run := func(bin string, agents int) (*itCerea, map[string]any, func()) {
		cerea := &itCerea{t: t}
		srv := httptest.NewServer(cerea)
		cmd := exec.Command(bin, "run", "--cerea", srv.URL, "--creds", credsPath, "--state-dir", state)
		cmd.Env, cmd.Dir = env, root
		log := &strings.Builder{}
		cmd.Stdout, cmd.Stderr = log, log
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		stop := func() {
			_ = cmd.Process.Signal(syscall.SIGTERM)
			select {
			case <-done:
			case <-time.After(30 * time.Second):
				_ = cmd.Process.Kill()
				<-done
			}
			srv.Close()
		}
		t.Cleanup(func() {
			stop()
			if t.Failed() {
				t.Logf("%s:\n%s", filepath.Base(bin), log)
			}
		})
		hello := cerea.wait("a hello with "+engine, time.Minute, func(f map[string]any) bool {
			b, _ := f["backends"].([]any)
			if f["type"] != "hello" || len(b) != agents {
				return false
			}
			was := b[0].(map[string]any)["engine"]
			return was == nil || was == engine // 0.108.0 did not name it
		})
		return cerea, hello, stop
	}
	scenario := func(body map[string]any) {
		raw, _ := json.Marshal(map[string]any{"scenario": body})
		resp, err := http.Post(mock.URL+"/__control/scenario", "application/json", strings.NewReader(string(raw)))
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
	}
	backendID := func(hello map[string]any) any { return hello["backends"].([]any)[0].(map[string]any)["id"] }

	old, hello, stop := run(prev, 1)
	kept := map[string]string{}
	for _, name := range []string{machineIDFileName, filepath.Base(policyPathFor(credsPath))} {
		body, err := os.ReadFile(filepath.Join(state, name))
		if err != nil {
			t.Fatal(err)
		}
		kept[name] = string(body)
	}
	ws := old.must("workspace.create", map[string]any{"path": work, "title": "it"})["workspace"].(map[string]any)["id"].(string)
	id := old.must("session.create", map[string]any{"workspaceId": ws, "backend": backendID(hello), "title": "kept"})["session"].(map[string]any)["id"].(string)
	scenario(map[string]any{"content": []string{"ok"}, "finishReason": "stop"})
	old.turn(id, "before the upgrade")
	stop()

	// Each agent it finds is a new hello: the last one has all three.
	up, _, _ := run(now, 3)
	for name, was := range kept {
		if body, err := os.ReadFile(filepath.Join(state, name)); string(body) != was {
			t.Errorf("%s changed: %v\n%s\nwas\n%s", name, err, body, was)
		}
	}
	for _, a := range up.must("agents.list", map[string]any{})["agents"].([]any) {
		t.Logf("agent %v", a)
	}
	found := false
	for _, s := range up.sessions() {
		found = found || s["id"] == id
	}
	if !found {
		t.Fatalf("the session is not listed: %v", up.sessions())
	}
	said, _ := json.Marshal(up.must("session.sync", map[string]any{"sessionId": id}))
	if !strings.Contains(string(said), "before the upgrade") {
		t.Errorf("what was said is gone: %s", said)
	}
	// A tool call still raises a card.
	proof := filepath.Join(work, "proof")
	tool, call := "bash", map[string]any{"command": "touch " + proof, "description": "x"}
	if engine == engineGoose {
		tool = "shell"
	}
	input, _ := json.Marshal(call)
	scenario(map[string]any{"routes": []map[string]any{{"lastUser": "after the upgrade", "scenario": map[string]any{
		"toolCalls": []map[string]any{{"id": "c1", "name": tool, "arguments": string(input)}}, "content": []string{"done"}, "finishReason": "stop"}}},
		"content": []string{"ok"}, "finishReason": "stop"})
	from := up.mark()
	prompt := map[string]any{"sessionId": id, "text": "after the upgrade"}
	if engine == engineGoose {
		// The earlier galopin left no record of its turns, so one of a moment ago
		// may be a terminal's: asked about once.
		if _, code := up.call("session.prompt", prompt); code != "open_elsewhere" {
			t.Errorf("a prompt right after the upgrade: %q", code)
		}
		prompt["force"] = true
	}
	up.must("session.prompt", prompt)
	n := 0
	up.wait("the turn to end", time.Minute, func(f map[string]any) bool {
		n++
		ev, _ := f["event"].(map[string]any)
		return n > from && f["sessionId"] == id && ev["kind"] == "status" && ev["status"] == "idle"
	})
	asked := false
	up.mu.Lock()
	for _, f := range up.log[from:] {
		ev, _ := f["event"].(map[string]any)
		asked = asked || ev != nil && ev["kind"] == "permission.asked"
	}
	up.mu.Unlock()
	if _, err := os.Stat(proof); err != nil || !asked {
		t.Errorf("asked %v, ran %v", asked, err)
	}
	if _, code := up.call("terminal.open", map[string]any{"workspaceId": ws, "cols": 80, "rows": 24}); code != "forbidden" {
		t.Errorf("a terminal on a computer paired without them: %q", code)
	}
}
