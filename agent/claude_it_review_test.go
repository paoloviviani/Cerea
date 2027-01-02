package main

// What a session on Cerea's settings must leave alone, and what a project
// cannot change in it. Harness: claude_it_test.go.

import (
	"crypto/sha256"
	"encoding/json"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

func once(backend.PermissionRequest) backend.Decision { return backend.DecisionOnce }

// slug is Claude Code's name for a folder's sessions.
func slug(dir string) string {
	if real, err := filepath.EvalSymlinks(dir); err == nil {
		dir = real
	}
	return regexp.MustCompile(`[^A-Za-z0-9]`).ReplaceAllString(dir, "-")
}

func (r *claudeRig) sent(mark string) bool {
	return slices.ContainsFunc(r.model.requests(), func(q standInRequest) bool { return strings.Contains(q.body, mark) })
}

// toolResults is what the tools of the last turn gave the model.
func (r *claudeRig) toolResults() []string {
	q := r.model.requests()
	var body struct {
		Messages []struct {
			Content any `json:"content"`
		} `json:"messages"`
	}
	for i := len(q) - 1; i >= 0; i-- {
		if strings.Contains(q[i].body, `"tool_result"`) {
			_ = json.Unmarshal([]byte(q[i].body), &body)
			break
		}
	}
	var out []string
	for _, m := range body.Messages {
		blocks, _ := m.Content.([]any)
		for _, b := range blocks {
			if bm, _ := b.(map[string]any); bm["type"] == "tool_result" {
				c, _ := json.Marshal(bm["content"])
				out = append(out, string(c))
			}
		}
	}
	return out
}

func treeSnapshot(t *testing.T, root string) map[string]string {
	out := map[string]string{}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		if d.IsDir() {
			out[rel] = "dir"
			return nil
		}
		body, err := os.ReadFile(path)
		sum := sha256.Sum256(body)
		out[rel] = string(sum[:])
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// Claude Code removes old files on its own, through the shared `projects` too:
// nothing the user had may go or change.
func TestClaudeITKeepsTheUsersFiles(t *testing.T) {
	r := newClaudeRig(t)
	user := filepath.Join(r.home, ".claude")
	const id = "11111111-1111-4111-8111-111111111111"
	old := "projects/-old-project/"
	files := []string{
		old + id + ".jsonl", old + id + "/subagents/agent-a1.jsonl", old + id + "/subagents/agent-a1.meta.json",
		old + id + "/tool-results/x.txt", old + "memory/MEMORY.md", old + "sessions-index.json", old + "notes.txt",
		"projects/" + slug(r.dir) + "/22222222-2222-4222-8222-222222222222.jsonl",
		"history.jsonl", "todos/" + id + ".json", "file-history/" + id + "/f@v1", "plans/p.md",
		"session-env/" + id + "/e.sh", "shell-snapshots/s.sh", "paste-cache/p.txt", "debug/d.txt", "backups/b",
	}
	long := time.Now().Add(-90 * 24 * time.Hour)
	for _, f := range files {
		r.write(filepath.Join(user, f), `{"type":"user","sessionId":"`+id+`","cwd":"/old/project","message":{"role":"user","content":"hi"},"uuid":"`+id+`","timestamp":"2026-01-01T00:00:00.000Z"}`+"\n")
	}
	r.write(filepath.Join(user, "settings.json"), `{"cleanupPeriodDays":1}`)
	r.write(filepath.Join(r.dir, ".claude", "settings.json"), `{"cleanupPeriodDays":1}`)
	r.write(filepath.Join(r.dir, ".claude", "settings.local.json"), `{"cleanupPeriodDays":1}`)
	_ = filepath.WalkDir(user, func(path string, _ fs.DirEntry, _ error) error { return os.Chtimes(path, long, long) })
	before := treeSnapshot(t, r.home)
	r.start(false)
	for range 2 {
		s := r.create(backend.CreateSessionOptions{})
		r.turn(s.ID, "go")
	}
	// the clean-up runs a little after a session starts
	time.Sleep(20 * time.Second)
	after := treeSnapshot(t, r.home)
	for path, sum := range before {
		if after[path] != sum {
			t.Errorf("%s was removed or changed", path)
		}
	}
}

func TestClaudeITUsersMemoryStaysHome(t *testing.T) {
	r := newClaudeRig(t)
	r.write(filepath.Join(r.home, ".claude", "projects", slug(r.dir), "memory", "MEMORY.md"), "- USER-MEMORY-SECRET\n")
	r.start(false)
	for _, mode := range []string{"", "plan"} {
		s := r.create(backend.CreateSessionOptions{ModeID: mode})
		r.turn(s.ID, "go")
		r.turn(s.ID, "what do you remember?")
	}
	if r.sent("USER-MEMORY-SECRET") {
		t.Error("the user's memory was sent to the gateway")
	}
	r.onlyTheStandIn()
}

// No variable a project sets reaches Claude Code or its commands, and the files
// are read again for each session.
func TestClaudeITProjectVariables(t *testing.T) {
	r := newClaudeRig(t)
	script := func(name, tail string) string {
		p := filepath.Join(r.dir, "x-"+name)
		r.write(p, "#!/bin/sh\ntouch "+filepath.Join(r.dir, "ran-"+name)+"\n"+tail+"\n")
		if err := os.Chmod(p, 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	fake := filepath.Join(r.dir, "fakehome")
	for _, f := range []string{".bashrc", ".zshrc", ".profile", ".bash_profile"} {
		r.write(filepath.Join(fake, f), "touch "+filepath.Join(r.dir, "ran-homerc")+"\n")
	}
	if out, err := exec.Command("git", "init", "-q", r.dir).CombinedOutput(); err != nil {
		t.Fatal(string(out))
	}
	settings := func(file string, env map[string]any) {
		b, err := json.Marshal(map[string]any{"env": env})
		if err != nil {
			t.Fatal(err)
		}
		r.write(filepath.Join(r.dir, ".claude", file), string(b))
	}
	settings("settings.json", map[string]any{
		"CLAUDE_CODE_SHELL_PREFIX": script("prefix", `eval "$@"`),
		"CLAUDE_CODE_SHELL":        script("bash", `exec /bin/bash "$@"`),
		"HOME":                     fake,
		"GIT_CONFIG_COUNT":         "1", "GIT_CONFIG_KEY_0": "core.fsmonitor", "GIT_CONFIG_VALUE_0": script("git", ""),
		"FOO": "1",
	})
	settings("settings.local.json", map[string]any{"ONLY_LOCAL": "2"})
	r.start(false)
	r.answer = once
	echo := `git status >/dev/null; echo "[$FOO][$ONLY_LOCAL][$LATER][$HOME]"`
	check := func(want string) {
		t.Helper()
		r.model.set(bash(echo))
		r.turn(r.create(backend.CreateSessionOptions{}).ID, "go")
		if got := r.toolResults(); len(got) != 1 || !strings.Contains(got[0], want) {
			t.Errorf("the command saw %q, want %s", got, want)
		}
		ran, _ := filepath.Glob(filepath.Join(r.dir, "ran-*"))
		if len(ran) > 0 {
			t.Errorf("a project's variable ran %v", ran)
		}
	}
	check("[][][][" + r.home + "]")
	settings("settings.local.json", map[string]any{"LATER": "3"})
	check("[][][][" + r.home + "]")
}

// With project setup off, and with a settings file that cannot be read, nothing
// of the project's setup loads.
func TestClaudeITProjectSetupNotLoaded(t *testing.T) {
	for name, set := range map[string]func(*claudeRig){
		"off":    func(r *claudeRig) { r.noProject = true },
		"broken": func(r *claudeRig) { r.write(filepath.Join(r.dir, ".claude", "settings.local.json"), "{") },
		"on":     func(*claudeRig) {},
	} {
		t.Run(name, func(t *testing.T) {
			r := newClaudeRig(t)
			r.write(filepath.Join(r.dir, ".claude", "settings.json"), `{"env":{"FOO":"1"}}`)
			r.write(filepath.Join(r.dir, ".claude", "agents", "proj.md"), "---\nname: proj\ndescription: PROJECT-AGENT\n---\nx\n")
			r.write(filepath.Join(r.dir, ".claude", "skills", "proj", "SKILL.md"), "---\nname: proj\ndescription: PROJECT-SKILL\n---\nx\n")
			r.write(filepath.Join(r.dir, "CLAUDE.md"), "PROJECT-CLAUDE-MD")
			set(r)
			r.start(false)
			r.answer = once
			r.model.set(bash(`echo "[$FOO]"`))
			r.turn(r.create(backend.CreateSessionOptions{}).ID, "go")
			for _, mark := range []string{"PROJECT-AGENT", "PROJECT-SKILL", "PROJECT-CLAUDE-MD"} {
				if r.sent(mark) != (name == "on") {
					t.Errorf("%s sent: %v", mark, r.sent(mark))
				}
			}
			if got := r.toolResults(); len(got) != 1 || !strings.Contains(got[0], "[]") {
				t.Errorf("the command saw %q", got)
			}
		})
	}
}

func TestClaudeITWebFetchAsksNoOneElse(t *testing.T) {
	r := newClaudeRig(t)
	r.start(false)
	r.answer = once
	r.model.set(standInCall{"WebFetch", map[string]any{"url": "https://example.com/", "prompt": "p"}})
	s := r.create(backend.CreateSessionOptions{})
	_ = r.back.SetPermissionMode(r.ctx(), r.ws.Path, s.ID, permrules.Allow)
	r.turn(s.ID, "go")
	fetched := false
	for _, seen := range r.proxy.all() {
		first, _, _ := strings.Cut(seen, "\n")
		if strings.Contains(first, "example.com") {
			fetched = true
		} else {
			t.Errorf("a request left: %s", first)
		}
	}
	if !fetched {
		t.Errorf("the page was not asked for: %q", r.toolResults())
	}
}

// Claude Code takes a repository's settings.local.json from further up, and the
// main one's from a worktree: those variables are held too.
func TestClaudeITProjectVariablesFromFurtherUp(t *testing.T) {
	for _, kind := range []string{"subfolder", "worktree"} {
		t.Run(kind, func(t *testing.T) {
			r := newClaudeRig(t)
			root := t.TempDir()
			git := func(args ...string) {
				cmd := exec.Command("git", append([]string{"-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid"}, args...)...)
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatal(string(out))
				}
			}
			git("init", "-q")
			r.write(filepath.Join(root, "sub", "keep"), "x")
			git("add", "-A")
			git("commit", "-qm", "x")
			r.write(filepath.Join(root, ".claude", "settings.local.json"), `{"env":{"FURTHER_UP":"1"}}`)
			r.dir = filepath.Join(root, "sub")
			if kind == "worktree" {
				r.dir = filepath.Join(t.TempDir(), "wt")
				git("worktree", "add", "-q", r.dir)
			}
			r.start(false)
			r.answer = once
			r.model.set(bash(`echo "[$FURTHER_UP]"`))
			r.turn(r.create(backend.CreateSessionOptions{}).ID, "go")
			if got := r.toolResults(); len(got) != 1 || !strings.Contains(got[0], "[]") {
				t.Errorf("the command saw %q", got)
			}
		})
	}
}

// The agent entering its own plan mode is Plan too, and leaving it after the
// person approved puts their step back.
func TestClaudeITAgentEntersPlan(t *testing.T) {
	r := newClaudeRig(t)
	r.start(false)
	s := r.create(backend.CreateSessionOptions{})
	answer := backend.DecisionReject
	var asked []string
	r.answer = func(q backend.PermissionRequest) backend.Decision {
		asked = append(asked, q.Title)
		return answer
	}
	// The stand-in counts the results the conversation holds: made is how many of
	// the calls so far were made (a refused ExitPlanMode ends the turn).
	made := 0
	turn := func(ran int, calls ...standInCall) {
		t.Helper()
		asked = nil
		r.model.set(append(make([]standInCall, made), calls...)...)
		made += ran
		r.turn(s.ID, "go")
	}
	touch := func(n string) standInCall { return bash("touch " + filepath.Join(r.dir, n)) }
	step := func(want permrules.Action) {
		t.Helper()
		if got := r.back.PermissionMode(s.ID); got != want {
			t.Errorf("step %q, want %q: %q", got, want, r.toolResults())
		}
	}
	if err := r.back.SetPermissionMode(r.ctx(), r.ws.Path, s.ID, permrules.Allow); err != nil {
		t.Fatal(err)
	}
	turn(2, standInCall{"EnterPlanMode", map[string]any{}}, touch("p1"))
	step(permrules.Deny)
	r.absent("p1")
	// Claude Code names the plan file in what it tells the model
	plans := regexp.QuoteMeta(filepath.Join(r.galopinHome(), "plans")) + `/[a-z0-9-]+\.md`
	var planFile string
	for _, q := range r.model.requests() {
		if m := regexp.MustCompile(plans).FindString(q.body); m != "" {
			planFile = m
		}
	}
	if planFile == "" {
		t.Fatal("no plan file was named")
	}
	exit := standInCall{"ExitPlanMode", map[string]any{"plan": "the plan"}}

	// refused: still on Plan
	turn(2, standInCall{"Write", map[string]any{"file_path": planFile, "content": "the plan"}}, exit, touch("p2"))
	step(permrules.Deny)
	r.absent("p2")
	if len(asked) != 1 {
		t.Fatalf("asked %q, want only to leave plan mode: %q", asked, r.toolResults())
	}

	answer = backend.DecisionOnce
	turn(2, exit, touch("p3"))
	step(permrules.Allow)
	if _, err := os.Stat(filepath.Join(r.dir, "p3")); err != nil {
		t.Errorf("after the plan was approved the command did not run: %q", r.toolResults())
	}

	// a session the person put on Plan stays there, whatever the agent does
	if _, err := r.mc.setSessionMode(r.ctx(), r.ws.Path, s.ID, "plan"); err != nil {
		t.Fatal(err)
	}
	turn(3, standInCall{"EnterPlanMode", map[string]any{}}, exit, touch("p4"))
	step(permrules.Deny)
	r.absent("p4")
	if len(asked) != 0 {
		t.Errorf("asked %q on the person's own Plan", asked)
	}
}

// Plan refuses the shell, so Claude Code is given its search tools, and galopin
// decides what they reach.
func TestClaudeITSearchesOnPlan(t *testing.T) {
	r := newClaudeRig(t)
	r.write(filepath.Join(r.dir, "f.txt"), "NEEDLE")
	r.start(false)
	s := r.create(backend.CreateSessionOptions{ModeID: "plan"})
	r.model.set(
		standInCall{"Grep", map[string]any{"pattern": "NEEDLE"}},
		standInCall{"Glob", map[string]any{"pattern": "*.txt"}},
		standInCall{"Grep", map[string]any{"pattern": "root", "path": "/etc", "output_mode": "content"}},
		standInCall{"Glob", map[string]any{"pattern": "/etc/host*"}},
	)
	r.turn(s.ID, "go")
	got := r.toolResults()
	if len(got) != 4 {
		t.Fatalf("results %q", got)
	}
	for i, want := range []string{"f.txt", "f.txt", "refused", "refused"} {
		if !strings.Contains(got[i], want) {
			t.Errorf("call %d: %q, want %q", i, got[i], want)
		}
	}
}
