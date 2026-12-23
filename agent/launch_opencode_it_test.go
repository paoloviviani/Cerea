package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/permrules"
)

// launchSetup is what `galopin launch opencode` works with, on a mock LLM in a
// scratch home.
func launchSetup(t *testing.T) (cfg backendopencode.Config, root, mockOrigin string) {
	t.Helper()
	if !itEnabled("GALOPIN_OPENCODE_IT", "PYSTINO_AGENT_OPENCODE_IT") {
		t.Skip("set GALOPIN_OPENCODE_IT=1 to run (spawns real opencode + a mock LLM)")
	}
	bin, err := backendopencode.ResolveBin("opencode")
	if err != nil {
		t.Skipf("opencode not available: %v", err)
	}
	mockOrigin = startMockLLM(t)
	setMockScenario(t, mockOrigin, "plainText")

	root = t.TempDir()
	for _, d := range []string{"home", "config", "data", "cache", "work"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	conf := map[string]any{
		"provider": map[string]any{"pystino": map[string]any{
			"npm": "@ai-sdk/openai-compatible", "name": "Mock",
			"options": map[string]any{"baseURL": mockOrigin + "/v1", "apiKey": "test-secret"},
			"models":  map[string]any{"mock-model": map[string]any{"name": "Mock", "limit": map[string]any{"context": 100000, "output": 8000}}},
		}},
		"enabled_providers": []string{"pystino"},
	}
	body, _ := json.Marshal(conf)
	confPath := filepath.Join(root, "opencode.json")
	if err := os.WriteFile(confPath, body, 0o644); err != nil {
		t.Fatal(err)
	}
	cfg = backendopencode.Config{
		Bin: bin, ConfigPath: confPath, StateDir: filepath.Join(root, "state"), TmpDir: filepath.Join(itTmpDir(t), "launch-tmp"),
		Env: []string{
			"HOME=" + filepath.Join(root, "home"), "XDG_CONFIG_HOME=" + filepath.Join(root, "config"),
			"XDG_DATA_HOME=" + filepath.Join(root, "data"), "XDG_CACHE_HOME=" + filepath.Join(root, "cache"),
			"PATH=" + os.Getenv("PATH"), "ANTHROPIC_API_KEY=sk-ant-must-not-matter",
		},
		Permissions: func() permrules.Layers { return permrules.Layers{} },
	}
	return cfg, root, mockOrigin
}

// TestLaunchEnvDrivesRealOpencodeIT runs one prompt through a real opencode
// started with exactly the environment and arguments `galopin launch opencode`
// builds (LaunchEnv/LaunchArgs), against the mock LLM, with a provider key in
// the inherited environment that must not matter. Gated like the other
// real-opencode ITs (GALOPIN_OPENCODE_IT=1).
func TestLaunchEnvDrivesRealOpencodeIT(t *testing.T) {
	cfg, root, _ := launchSetup(t)
	bin := cfg.Bin
	env, err := backendopencode.LaunchEnv(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, backendopencode.LaunchArgs(cfg, []string{"run", "-m", "pystino/mock-model", "say hello"})...)
	cmd.Env = env
	cmd.Dir = filepath.Join(root, "work")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("opencode run: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "Hello") {
		t.Fatalf("output lacks the mock's reply:\n%s", out)
	}
}

// markedProcesses lists the processes that carry mark in their environment.
func markedProcesses(mark string) map[int]string {
	out := map[int]string{}
	dirs, _ := filepath.Glob("/proc/[0-9]*")
	for _, d := range dirs {
		env, err := os.ReadFile(filepath.Join(d, "environ"))
		if err != nil || !strings.Contains(string(env), mark) {
			continue
		}
		pid, _ := strconv.Atoi(filepath.Base(d))
		cmd, _ := os.ReadFile(filepath.Join(d, "cmdline"))
		out[pid] = strings.ReplaceAll(string(cmd), "\x00", " ")
	}
	return out
}

// The interactive client, on a terminal: its server is this launch's own, and
// closing the client leaves nothing running.
func TestTheLaunchedInteractiveOpencodeLeavesNoServiceIT(t *testing.T) {
	cfg, root, _ := launchSetup(t)
	term, err := exec.LookPath("script")
	if err != nil {
		t.Skip("no 'script' to give opencode a terminal")
	}
	env, err := backendopencode.LaunchEnv(cfg)
	if err != nil {
		t.Fatal(err)
	}
	mark := "GALOPIN_IT_LAUNCH=" + root
	env = append(env, mark, "TERM=xterm-256color", "XDG_STATE_HOME="+filepath.Join(root, "xdg-state"), "XDG_RUNTIME_DIR="+filepath.Join(root, "xdg-run"))
	line := strings.Join(append([]string{cfg.Bin}, backendopencode.LaunchArgs(cfg, nil)...), " ")
	cmd := exec.Command(term, "-qfec", line, "/dev/null")
	cmd.Env, cmd.Dir = env, filepath.Join(root, "work")
	keyboard, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	killAll := func() {
		for pid := range markedProcesses(mark) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
	t.Cleanup(killAll)
	// The client starts its server with this launch's environment, which is what
	// marks it. No prompt is sent: which model a client opens on is opencode's.
	serving := func() bool {
		for _, line := range markedProcesses(mark) {
			if strings.Contains(line, " serve ") {
				return true
			}
		}
		return false
	}
	deadline := time.Now().Add(60 * time.Second)
	for !serving() {
		if time.Now().After(deadline) {
			t.Fatalf("the client started no server: %v", markedProcesses(mark))
		}
		time.Sleep(200 * time.Millisecond)
	}
	time.Sleep(2 * time.Second) // past its start
	// opencode's shared background service would keep whatever environment
	// started it first, and stays for a while after its last client.
	for _, line := range markedProcesses(mark) {
		if strings.Contains(line, "--service") {
			t.Fatalf("the client uses opencode's background service: %s", line)
		}
	}
	// the user closes their client: the pty and everything on it
	for pid, line := range markedProcesses(mark) {
		if !strings.Contains(line, "serve") {
			_ = syscall.Kill(pid, syscall.SIGTERM)
		}
	}
	_ = keyboard.Close()
	_ = cmd.Wait()
	deadline = time.Now().Add(20 * time.Second)
	for len(markedProcesses(mark)) > 0 {
		if time.Now().After(deadline) {
			t.Fatalf("still running after the client closed: %v", markedProcesses(mark))
		}
		time.Sleep(200 * time.Millisecond)
	}
}
