package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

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
