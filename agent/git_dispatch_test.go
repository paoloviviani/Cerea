package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"galopin/internal/files"
	"galopin/internal/link"
	"galopin/internal/policy"
	"galopin/internal/sessions"
	"galopin/internal/workspaces"
)

// writable is the default policy with the editor's writes on.
func writable() policy.Policy {
	pol := policy.Default()
	pol.FileWrite = policy.FileWriteAllowed
	return pol
}

// gitMachine is a machine over a fresh git repository with one commit, a
// changed file, an untracked file and a denied one (id_rsa). The identity is
// set in the repository's own config, standing for "the machine's git config".
func gitMachine(t *testing.T, pol policy.Policy, init bool) (*machine, string, string) {
	t.Helper()
	reg, err := workspaces.Load(filepath.Join(t.TempDir(), "workspaces.json"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_SYSTEM=/dev/null")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if init {
		run("init", "-q", "-b", "main")
		run("config", "user.name", "Ada Lovelace")
		run("config", "user.email", "ada@example.test")
		write("main.go", "package main\n")
		run("add", ".")
		run("commit", "-q", "-m", "first")
		write("main.go", "package main\n\nfunc main() {}\n")
		write("notes.txt", "todo\n")
		write("id_rsa", "KEY\n")
	}
	w, err := reg.Create("ws", dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	back := &fakeBackend{}
	return newMachine(reg, back, sessions.New(back, pol), pol), w.ID, dir
}

func gitCall(t *testing.T, mc *machine, op, args string) (string, string, string) {
	t.Helper()
	res, operr := mc.Handle(context.Background(), op, json.RawMessage(args))
	if operr != nil {
		return "", operr.Code, operr.Message
	}
	b, _ := json.Marshal(res)
	return string(b), "", ""
}

func gitOut(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestGitPanelOpsStageCommitAndBranch(t *testing.T) {
	mc, ws, dir := gitMachine(t, writable(), true)
	a := `{"workspaceId":"` + ws + `"`

	out, code, _ := gitCall(t, mc, "git.status", a+`}`)
	if code != "" || !strings.Contains(out, `"branch":"main"`) || !strings.Contains(out, `"path":"main.go","x":".","y":"M"`) || !strings.Contains(out, `"path":"notes.txt","x":"?","y":"?"`) {
		t.Fatalf("status = %s %s", out, code)
	}
	if strings.Contains(out, "id_rsa") {
		t.Errorf("status names a denied file: %s", out)
	}

	out, code, _ = gitCall(t, mc, "git.diff", a+`,"path":"main.go"}`)
	if code != "" || !strings.Contains(out, `"base":"package main\n"`) || !strings.Contains(out, `func main() {}`) || !strings.Contains(out, `"baseName":"index"`) {
		t.Fatalf("diff = %s %s", out, code)
	}
	if out, code, _ = gitCall(t, mc, "git.diff", a+`,"path":"notes.txt"}`); code != "" || !strings.Contains(out, `"newFile":true`) {
		t.Errorf("new file diff = %s %s", out, code)
	}
	if _, code, _ = gitCall(t, mc, "git.diff", a+`,"path":"id_rsa"}`); code != "forbidden" {
		t.Errorf("denied diff = %q", code)
	}
	if _, code, _ = gitCall(t, mc, "git.diff", a+`,"path":".git/config"}`); code != "invalid" {
		t.Errorf(".git diff = %q", code)
	}

	// Nothing staged: refused with a plain message.
	if _, code, msg := gitCall(t, mc, "git.commit", a+`,"message":"x"}`); code != "invalid" || !strings.Contains(msg, "nothing is staged") {
		t.Errorf("empty commit = %q %q", code, msg)
	}
	if _, code, _ = gitCall(t, mc, "git.stage", a+`,"paths":["main.go","id_rsa"]}`); code != "forbidden" {
		t.Errorf("staging a denied file = %q", code)
	}
	if _, code, _ = gitCall(t, mc, "git.stage", a+`,"paths":["main.go","notes.txt"]}`); code != "" {
		t.Fatalf("stage = %q", code)
	}
	if got := gitOut(t, dir, "diff", "--cached", "--name-only"); got != "main.go\nnotes.txt" {
		t.Fatalf("index = %q", got)
	}
	out, _, _ = gitCall(t, mc, "git.diff", a+`,"path":"main.go","staged":true}`)
	if !strings.Contains(out, `"baseName":"HEAD"`) || !strings.Contains(out, `"base":"package main\n"`) || !strings.Contains(out, `func main() {}`) {
		t.Errorf("staged diff = %s", out)
	}
	if _, code, _ = gitCall(t, mc, "git.unstage", a+`,"paths":["notes.txt"]}`); code != "" {
		t.Fatalf("unstage = %q", code)
	}
	if got := gitOut(t, dir, "diff", "--cached", "--name-only"); got != "main.go" {
		t.Fatalf("index after unstage = %q", got)
	}

	out, code, msg := gitCall(t, mc, "git.commit", a+`,"message":"Add main\n\nbody"}`)
	if code != "" || !strings.Contains(out, `"summary":"Add main"`) {
		t.Fatalf("commit = %s %s %s", out, code, msg)
	}
	if got := gitOut(t, dir, "log", "-1", "--format=%an <%ae>|%s"); got != "Ada Lovelace <ada@example.test>|Add main" {
		t.Errorf("commit = %q, want the machine's identity", got)
	}
	var c struct{ Commit string }
	_ = json.Unmarshal([]byte(out), &c)
	if c.Commit != gitOut(t, dir, "rev-parse", "HEAD") {
		t.Errorf("returned %q, HEAD is something else", c.Commit)
	}

	// Branches: create switches, list marks the current one, switch goes back.
	if out, code, _ = gitCall(t, mc, "git.branch", a+`,"action":"create","name":"feature/x"}`); code != "" || !strings.Contains(out, `"current":"feature/x"`) {
		t.Fatalf("create = %s %s", out, code)
	}
	if got := gitOut(t, dir, "branch", "--show-current"); got != "feature/x" {
		t.Errorf("branch = %q", got)
	}
	if out, _, _ = gitCall(t, mc, "git.branch", a+`}`); !strings.Contains(out, `{"name":"main","current":false}`) || !strings.Contains(out, `{"name":"feature/x","current":true}`) {
		t.Errorf("list = %s", out)
	}
	if _, code, _ = gitCall(t, mc, "git.branch", a+`,"action":"create","name":"feature/x"}`); code != "invalid" {
		t.Errorf("duplicate branch = %q", code)
	}
	for _, bad := range []string{"-D", "a b", "x..y", ""} {
		if _, code, _ = gitCall(t, mc, "git.branch", a+`,"action":"create","name":"`+bad+`"}`); code != "invalid" {
			t.Errorf("branch %q = %q, want invalid", bad, code)
		}
	}
	if _, code, _ = gitCall(t, mc, "git.branch", a+`,"action":"switch","name":"nope"}`); code != "not_found" {
		t.Errorf("switch to nothing = %q", code)
	}
	if _, code, _ = gitCall(t, mc, "git.branch", a+`,"action":"switch","name":"main"}`); code != "" || gitOut(t, dir, "branch", "--show-current") != "main" {
		t.Errorf("switch = %q", code)
	}
}

func TestGitPanelRefusesAWriteThatWouldLoseWork(t *testing.T) {
	mc, ws, dir := gitMachine(t, writable(), true)
	a := `{"workspaceId":"` + ws + `"`
	gitOut(t, dir, "branch", "other")
	gitOut(t, dir, "switch", "-q", "other")
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package other\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	gitOut(t, dir, "commit", "-qam", "other change")
	gitOut(t, dir, "switch", "-q", "main")
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package mine\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, code, msg := gitCall(t, mc, "git.branch", a+`,"action":"switch","name":"other"}`)
	if code != "invalid" || !strings.Contains(msg, "overwritten") {
		t.Errorf("switch over local changes = %q %q", code, msg)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "main.go")); string(got) != "package mine\n" {
		t.Errorf("the working file was touched: %q", got)
	}
}

func TestGitPanelWithoutAnIdentityAsksForOne(t *testing.T) {
	mc, ws, dir := gitMachine(t, writable(), true)
	gitOut(t, dir, "config", "--unset", "user.name")
	gitOut(t, dir, "config", "--unset", "user.email")
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_SYSTEM", "/dev/null")
	t.Setenv("GIT_AUTHOR_NAME", "")
	t.Setenv("GIT_COMMITTER_NAME", "")
	t.Setenv("EMAIL", "")
	t.Setenv("HOME", t.TempDir())
	a := `{"workspaceId":"` + ws + `"`
	gitCall(t, mc, "git.stage", a+`,"paths":["main.go"]}`)
	_, code, msg := gitCall(t, mc, "git.commit", a+`,"message":"x"}`)
	if code != "invalid" || !strings.Contains(msg, "user.name") {
		t.Errorf("commit without identity = %q %q", code, msg)
	}
}

func TestGitPanelRefusesANonRepoAndASubfolder(t *testing.T) {
	mc, ws, _ := gitMachine(t, writable(), false)
	a := `{"workspaceId":"` + ws + `"`
	for op, args := range map[string]string{
		"git.status": a + `}`, "git.diff": a + `,"path":"a.txt"}`, "git.stage": a + `,"paths":["a.txt"]}`,
		"git.unstage": a + `,"paths":["a.txt"]}`, "git.commit": a + `,"message":"m"}`, "git.branch": a + `}`,
	} {
		if _, code, msg := gitCall(t, mc, op, args); code != "invalid" || !strings.Contains(msg, "not a git repository") {
			t.Errorf("%s in a plain folder = %q %q", op, code, msg)
		}
	}
	// A workspace that is a subfolder of a repository is refused too: paths
	// would be relative to the wrong folder.
	mc2, ws2, dir := gitMachine(t, writable(), true)
	sub := filepath.Join(dir, "sub")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	w, err := mc2.workspaces.Create("sub", sub, nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = ws2
	if _, code, msg := gitCall(t, mc2, "git.status", `{"workspaceId":"`+w.ID+`"}`); code != "invalid" || !strings.Contains(msg, "top folder") {
		t.Errorf("subfolder = %q %q", code, msg)
	}
}

func TestGitPanelFollowsThePolicy(t *testing.T) {
	mc, ws, dir := gitMachine(t, policy.Default(), true)
	a := `{"workspaceId":"` + ws + `"`
	// Reads still work with fileWrite denied; every write is refused.
	if _, code, _ := gitCall(t, mc, "git.status", a+`}`); code != "" {
		t.Errorf("status with fileWrite denied = %q", code)
	}
	if _, code, _ := gitCall(t, mc, "git.branch", a+`}`); code != "" {
		t.Errorf("branch list with fileWrite denied = %q", code)
	}
	for op, args := range map[string]string{
		"git.stage": a + `,"paths":["main.go"]}`, "git.unstage": a + `,"paths":["main.go"]}`,
		"git.commit": a + `,"message":"m"}`, "git.branch": a + `,"action":"create","name":"x"}`,
	} {
		if _, code, msg := gitCall(t, mc, op, args); code != "forbidden" || !strings.Contains(msg, "file saving is off") {
			t.Errorf("%s = %q %q, want forbidden", op, code, msg)
		}
	}
	if got := gitOut(t, dir, "diff", "--cached", "--name-only"); got != "" {
		t.Errorf("a refused stage changed the index: %q", got)
	}

	off := writable()
	off.Files = policy.FilesOff
	mc, ws, _ = gitMachine(t, off, true)
	for _, op := range []string{"git.status", "git.diff", "git.stage", "git.unstage", "git.commit", "git.branch"} {
		if _, code, msg := gitCall(t, mc, op, `{"workspaceId":"`+ws+`","path":"main.go","paths":["main.go"],"message":"m"}`); code != "forbidden" || !strings.Contains(msg, "--no-files") {
			t.Errorf("%s with files off = %q %q", op, code, msg)
		}
	}
}

func TestGitPanelNeverUsesARemoteOrALiteralPathspec(t *testing.T) {
	mc, ws, dir := gitMachine(t, writable(), true)
	a := `{"workspaceId":"` + ws + `"`
	// A pathspec magic or a glob is a file name, not a pattern: "*" stages nothing.
	if _, code, _ := gitCall(t, mc, "git.stage", a+`,"paths":["*"]}`); code == "" {
		if got := gitOut(t, dir, "diff", "--cached", "--name-only"); got != "" {
			t.Errorf("a glob staged %q", got)
		}
	}
	if _, code, _ := gitCall(t, mc, "git.stage", a+`,"paths":["../x"]}`); code != "invalid" {
		t.Errorf("a path leaving the workspace = %q", code)
	}
}

// installHook writes an executable hook into the test repository.
func installHook(t *testing.T, dir, name, body string) {
	t.Helper()
	path := filepath.Join(dir, ".git", "hooks", name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func commitCall(t *testing.T, mc *machine, ws, msg string) (string, *link.OpError) {
	t.Helper()
	args, _ := json.Marshal(map[string]string{"workspaceId": ws, "message": msg})
	res, operr := mc.Handle(context.Background(), "git.commit", args)
	if operr != nil {
		return "", operr
	}
	b, _ := json.Marshal(res)
	return string(b), nil
}

func stageMain(t *testing.T, mc *machine, ws string) {
	t.Helper()
	if _, code, msg := gitCall(t, mc, "git.stage", `{"workspaceId":"`+ws+`","paths":["main.go"]}`); code != "" {
		t.Fatalf("stage: %s %s", code, msg)
	}
}

func TestGitCommitRunsHooksLikeATerminalCommit(t *testing.T) {
	mc, ws, dir := gitMachine(t, writable(), true)
	stageMain(t, mc, ws)
	// A passing hook: its output comes back, stdin is closed (cat ends at once),
	// the cwd is the workspace, and commit-msg sees the message.
	installHook(t, dir, "pre-commit", `cat >/dev/null; echo "lint ok in $(basename "$PWD")"`)
	installHook(t, dir, "commit-msg", `grep -q "ship it" "$1" || { echo "message must say ship it"; exit 1; }`)
	_, operr := commitCall(t, mc, ws, "nope")
	if operr == nil || operr.Code != "invalid" || !strings.Contains(operr.Message, "did not happen") {
		t.Fatalf("a failing commit-msg = %+v", operr)
	}
	details, _ := operr.Details.(map[string]any)
	if details["reason"] != "failed" || !strings.Contains(details["output"].(string), "message must say ship it") {
		t.Errorf("details = %+v, want the hook's output", details)
	}
	if got := gitOut(t, dir, "log", "--oneline"); strings.Count(got, "\n") != 0 {
		t.Errorf("a refused commit made one: %q", got)
	}
	out, operr := commitCall(t, mc, ws, "ship it")
	if operr != nil {
		t.Fatalf("commit = %+v", operr)
	}
	if !strings.Contains(out, `"output":"lint ok in `) {
		t.Errorf("result = %s, want the hook's output", out)
	}
	if got := gitOut(t, dir, "log", "-1", "--format=%s"); got != "ship it" {
		t.Errorf("subject = %q", got)
	}
}

func TestGitCommitFailingHookAbortsAndShowsItsOutput(t *testing.T) {
	mc, ws, dir := gitMachine(t, writable(), true)
	stageMain(t, mc, ws)
	installHook(t, dir, "pre-commit", `i=1; while [ $i -le 300 ]; do echo "line $i"; i=$((i+1)); done; echo "style: bad" >&2; exit 1`)
	_, operr := commitCall(t, mc, ws, "x")
	if operr == nil || operr.Code != "invalid" {
		t.Fatalf("commit = %+v", operr)
	}
	out := operr.Details.(map[string]any)["output"].(string)
	// The end of the output, capped to 200 lines, with a mark that it was cut.
	if !strings.Contains(out, "style: bad") || !strings.Contains(out, "line 300") || strings.Contains(out, "line 1\n") || !strings.HasPrefix(out, "…") {
		t.Errorf("output not the capped tail: %q …", out[:min(len(out), 80)])
	}
	if n := strings.Count(out, "\n") + 1; n > files.MaxHookOutputLines+2 {
		t.Errorf("%d lines", n)
	}
	// Nothing was committed, and the file is still staged for another try.
	if got := gitOut(t, dir, "diff", "--cached", "--name-only"); got != "main.go" {
		t.Errorf("index = %q", got)
	}
}

func TestGitCommitHookThatRewritesAFileShowsAsChanged(t *testing.T) {
	mc, ws, dir := gitMachine(t, writable(), true)
	stageMain(t, mc, ws)
	installHook(t, dir, "pre-commit", `echo "// formatted" >> main.go`)
	if _, operr := commitCall(t, mc, ws, "x"); operr != nil {
		t.Fatalf("commit = %+v", operr)
	}
	out, _, _ := gitCall(t, mc, "git.status", `{"workspaceId":"`+ws+`"}`)
	if !strings.Contains(out, `"path":"main.go","x":".","y":"M"`) {
		t.Errorf("status = %s, want main.go changed after the hook rewrote it", out)
	}
}

func TestGitCommitStopsAHookThatRunsPastTheLimit(t *testing.T) {
	old := files.CommitTimeout
	files.CommitTimeout = 700 * time.Millisecond
	defer func() { files.CommitTimeout = old }()
	mc, ws, dir := gitMachine(t, writable(), true)
	stageMain(t, mc, ws)
	// A child that outlives the hook and keeps the pipe open: the whole group is stopped.
	installHook(t, dir, "pre-commit", `echo "starting"; sleep 30 & sleep 30`)
	start := time.Now()
	_, operr := commitCall(t, mc, ws, "x")
	if time.Since(start) > 10*time.Second {
		t.Fatalf("took %s", time.Since(start))
	}
	if operr == nil || operr.Code != "invalid" || !strings.Contains(operr.Message, "was stopped") {
		t.Fatalf("commit = %+v", operr)
	}
	details := operr.Details.(map[string]any)
	if details["reason"] != "timeout" || !strings.Contains(details["output"].(string), "starting") {
		t.Errorf("details = %+v", details)
	}
	if got := gitOut(t, dir, "log", "--oneline"); strings.Count(got, "\n") != 0 {
		t.Errorf("a stopped commit made one: %q", got)
	}
}
