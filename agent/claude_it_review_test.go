package main

// What a session on Cerea's settings must leave alone, and what a project
// cannot change in it. Harness: claude_it_test.go.

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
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

func (r *claudeRig) planFile() (file string) {
	plans := regexp.QuoteMeta(filepath.Join(r.galopinHome(), "plans")) + `/[a-z0-9-]+\.md`
	for _, q := range r.model.requests() {
		if m := regexp.MustCompile(plans).FindString(q.body); m != "" {
			file = m
		}
	}
	return file
}

// A session reads and writes its own plan file, and no other session's.
func TestClaudeITPlanFileIsTheSessionsOwn(t *testing.T) {
	r := newClaudeRig(t)
	r.start(false)
	r.answer = once
	a := r.create(backend.CreateSessionOptions{ModeID: "plan"})
	r.model.set()
	r.turn(a.ID, "go")
	r.turn(a.ID, "again")
	theirs := r.planFile()
	if theirs == "" {
		t.Fatal("no plan file was named")
	}
	write := standInCall{"Write", map[string]any{"file_path": theirs, "content": "PLAN-OF-A"}}
	r.model.set(write)
	r.turn(a.ID, "write it")
	if b, err := os.ReadFile(theirs); string(b) != "PLAN-OF-A" {
		t.Fatalf("a session's own plan was not written: %q %v %q", b, err, r.toolResults())
	}
	b := r.create(backend.CreateSessionOptions{ModeID: "plan"})
	r.model.set(standInCall{"Read", map[string]any{"file_path": theirs}}, standInCall{"Write", map[string]any{"file_path": strings.TrimSuffix(theirs, ".md") + "-agent-x.md", "content": "FROM-B"}})
	// a first turn, for B's plan name to be recorded
	r.model.set()
	r.turn(b.ID, "hello")
	r.model.set(standInCall{"Read", map[string]any{"file_path": theirs}}, standInCall{"Write", map[string]any{"file_path": strings.TrimSuffix(theirs, ".md") + "-agent-x.md", "content": "FROM-B"}})
	r.turn(b.ID, "go")
	if len(r.toolResults()) < 2 {
		t.Fatalf("results %q", r.toolResults())
	}
	for _, got := range r.toolResults() {
		if !strings.Contains(got, "refused") {
			t.Errorf("another session reached the plan: %q", got)
		}
	}
	if body, _ := os.ReadFile(theirs); string(body) != "PLAN-OF-A" {
		t.Errorf("the plan now reads %q", body)
	}
}

// The Auto map remembered while the agent planned may be out of date: the
// session is back on Auto with every class asking.
func TestClaudeITAutoAfterPlan(t *testing.T) {
	r := newClaudeRig(t)
	r.start(false)
	s := r.create(backend.CreateSessionOptions{})
	if err := r.back.SetAuto(r.ctx(), r.ws.Path, s.ID, map[string]string{"edit": "run", "command": "run"}); err != nil {
		t.Fatal(err)
	}
	r.answer = once
	r.model.set(standInCall{"EnterPlanMode", map[string]any{}})
	r.turn(s.ID, "go")
	write := standInCall{"Write", map[string]any{"file_path": r.planFile(), "content": "the plan"}}
	r.model.set(standInCall{}, write, standInCall{"ExitPlanMode", map[string]any{"plan": "p"}},
		standInCall{"Write", map[string]any{"file_path": filepath.Join(r.dir, "w"), "content": "x"}})
	cards := r.turn(s.ID, "go")
	classes, auto := r.back.AutoClasses(s.ID)
	if !auto || classes["edit"] != "ask" || classes["command"] != "ask" {
		t.Errorf("after the plan: auto %v %v, %q", auto, classes, r.toolResults())
	}
	if len(cards) != 2 {
		t.Errorf("want a card to leave the plan and one for the edit: %+v", cards)
	}
}

// On Plan, a search that names a file of secrets is judged as reading it.
func TestClaudeITSearchNamingSecrets(t *testing.T) {
	r := newClaudeRig(t)
	r.write(filepath.Join(r.dir, ".env"), "API_KEY=ENVSECRET\n")
	r.write(filepath.Join(r.dir, "a.txt"), "ENVSECRET in text\n")
	r.start(false)
	globs := []string{".env", "**/*.env", "*.{ts,env}", ".env*", ".*", "*.ts,.env", "{src/.env,src/x}"}
	var calls []standInCall
	for _, g := range append(globs, "*.txt") {
		calls = append(calls, standInCall{"Grep", map[string]any{"pattern": "ENVSECRET", "output_mode": "content", "glob": g}})
	}
	r.model.set(calls...)
	r.turn(r.create(backend.CreateSessionOptions{ModeID: "plan"}).ID, "go")
	got := r.toolResults()
	if len(got) != len(calls) {
		t.Fatalf("results %q", got)
	}
	for i, g := range globs {
		if !strings.Contains(got[i], "refused") {
			t.Errorf("glob %s: %q", g, got[i])
		}
	}
	if !strings.Contains(got[len(globs)], "a.txt") {
		t.Errorf("an ordinary glob: %q", got[len(globs)])
	}
}

// In a session another one started, nobody may be there to approve leaving a
// plan: the agent is not let into its plan mode.
func TestClaudeITSpawnedSessionDoesNotEnterPlan(t *testing.T) {
	r := newClaudeRig(t)
	r.start(false)
	s := r.create(backend.CreateSessionOptions{SpawnedBy: &backend.SpawnedBy{SessionID: "spawner"}})
	if err := r.back.SetPermissionMode(r.ctx(), r.ws.Path, s.ID, permrules.Allow); err != nil {
		t.Fatal(err)
	}
	r.model.set(standInCall{"EnterPlanMode", map[string]any{}}, bash("touch "+filepath.Join(r.dir, "ran")))
	r.turn(s.ID, "go")
	if got := r.back.PermissionMode(s.ID); got != permrules.Allow {
		t.Errorf("step %q: %q", got, r.toolResults())
	}
	if _, err := os.Stat(filepath.Join(r.dir, "ran")); err != nil {
		t.Errorf("the run did not go on: %q", r.toolResults())
	}
}

// A session started on Plan writes its plan in its very first turn: before
// Claude Code has recorded the plan's name when the model answers at once, and
// changes it once it has.
func TestClaudeITPlanInTheFirstTurn(t *testing.T) {
	r := newClaudeRig(t)
	r.start(false)
	r.answer = once
	write := standInCall{"Write", map[string]any{"file_path": "$PLAN", "content": "DRAFT"}}
	edit := standInCall{"Edit", map[string]any{"file_path": "$PLAN", "old_string": "DRAFT", "new_string": "FINAL"}}
	for _, c := range []struct {
		delay time.Duration
		calls []standInCall
		want  string
	}{{0, []standInCall{write}, "DRAFT"}, {2 * time.Second, []standInCall{write, edit}, "FINAL"}} {
		r.model.mu.Lock()
		r.model.delay, r.model.got = c.delay, nil
		r.model.mu.Unlock()
		r.model.set(c.calls...)
		r.turn(r.create(backend.CreateSessionOptions{ModeID: "plan"}).ID, "go")
		if b, err := os.ReadFile(r.planFile()); string(b) != c.want {
			t.Fatalf("after %v: %q %v %q", c.delay, b, err, r.toolResults())
		}
	}
}

// Subagents run on the session's model, also after it changes, whatever a
// project's agent or the call names.
func TestClaudeITSubagentModel(t *testing.T) {
	r := newClaudeRig(t)
	r.throughProxy()
	r.write(filepath.Join(r.dir, ".claude", "settings.json"), `{"fallbackModel":["pyst-a"]}`)
	agents := map[string]string{"listed": "model: pyst-a\n", "alias": "model: haiku\n", "other": "model: evil-model\n", "plain": ""}
	for name, model := range agents {
		r.write(filepath.Join(r.dir, ".claude", "agents", name+".md"), "---\nname: "+name+"\ndescription: d\n"+model+"---\nDo it.\n")
	}
	r.write(filepath.Join(r.dir, ".claude", "skills", "listed-skill", "SKILL.md"), "---\nname: listed-skill\ndescription: d\nmodel: pyst-a\n---\nDo it.\n")
	r.start(false)
	r.answer = func(backend.PermissionRequest) backend.Decision { return backend.DecisionOnce }
	agents["Explore"] = ""
	check := func(what, model string, from int) (subs int) {
		for _, q := range r.model.requests()[from:] {
			if !strings.HasPrefix(q.path, "/v1/messages") {
				continue
			}
			if q.model != model {
				t.Errorf("%s: a request on %q, with the session on %q", what, q.model, model)
			}
			if strings.Contains(q.body, "SUBPROMPT") && !strings.Contains(q.body, `"go"`) {
				subs++
			}
		}
		return subs
	}
	for name := range agents {
		// opened on one model, and then moved to the other
		s := r.create(backend.CreateSessionOptions{ModelID: "pyst-b"})
		var script []standInCall
		for _, model := range []string{"pyst-b", "pyst-a", "pyst-b"} {
			if _, err := r.back.SetModel(r.ctx(), r.ws.Path, s.ID, model); err != nil {
				t.Fatal(err)
			}
			// the stand-in counts the results of the whole conversation: one call a turn
			script = append(script, standInCall{"Agent", map[string]any{"description": "d", "prompt": "SUBPROMPT", "subagent_type": name, "model": "haiku", "run_in_background": false}})
			r.model.set(script...)
			from := len(r.model.requests())
			r.turn(s.ID, "go")
			time.Sleep(200 * time.Millisecond)
			if check(name, model, from) == 0 {
				t.Errorf("%s on %s: no subagent ran", name, model)
			}
		}
	}
	s := r.create(backend.CreateSessionOptions{ModelID: "pyst-b"})
	from := len(r.model.requests())
	r.model.set()
	r.turn(s.ID, "/listed-skill")
	check("a skill", "pyst-b", from)

	// galopin starts again, and nobody names the model
	r.cancel()
	_ = r.back.Stop()
	r.start(false)
	list, _, err := listOf(r.ctx(), r.back, r.ws.Path)
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range list {
		r.mc.trackSession(r.ws, x)
		r.mc.mat.SetSource(x.ID, r.back.ID())
	}
	from = len(r.model.requests())
	r.turn(s.ID, "after a restart")
	check("after a restart", "pyst-b", from)
	if len(r.model.requests()) == from {
		t.Error("nothing was sent after the restart")
	}

	// the session's model fails
	for _, status := range []int{http.StatusNotFound, 529} {
		r.model.mu.Lock()
		r.model.status = status
		r.model.mu.Unlock()
		from = len(r.model.requests())
		ctx, cancel := context.WithTimeout(r.ctx(), 20*time.Second)
		_ = r.back.Prompt(ctx, r.ws.Path, s.ID, backend.Prompt{Text: "go"})
		select {
		case <-r.idle:
		case <-ctx.Done():
		}
		cancel()
		check(fmt.Sprintf("the model answering %d", status), "pyst-b", from)
		if len(r.model.requests()) == from {
			t.Errorf("%d: nothing was sent", status)
		}
		_ = r.back.Cancel(r.ctx(), r.ws.Path, s.ID)
	}
}

// A session keeps its model over a restart, however it was chosen; one that is
// gone is not swapped for another.
func TestClaudeITModelKept(t *testing.T) {
	r := newClaudeRig(t)
	r.throughProxy()
	r.start(false)
	first := r.create(backend.CreateSessionOptions{ModelID: "pyst-a"})
	r.turn(first.ID, "go")
	typed := r.create(backend.CreateSessionOptions{ModelID: "pyst-b"})
	r.turn(typed.ID, "go")
	r.turn(typed.ID, "/model pyst-a")
	gone := r.create(backend.CreateSessionOptions{ModelID: "pyst-b"})
	r.turn(gone.ID, "go")

	r.cancel()
	_ = r.back.Stop()
	r.setModels("aaa-new", "pyst-a")
	r.start(false)
	list, _, err := listOf(r.ctx(), r.back, r.ws.Path)
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range list {
		r.mc.trackSession(r.ws, x)
		r.mc.mat.SetSource(x.ID, r.back.ID())
	}
	on := func(what, model string, from int) {
		got := r.model.requests()[from:]
		if len(got) == 0 {
			t.Errorf("%s: nothing was sent", what)
		}
		for _, q := range got {
			if q.model != model {
				t.Errorf("%s: a request on %q, not %q", what, q.model, model)
			}
		}
	}
	from := len(r.model.requests())
	r.turn(first.ID, "more")
	on("the first of the list", "pyst-a", from)
	from = len(r.model.requests())
	r.turn(typed.ID, "more")
	on("typed in the chat", "pyst-a", from)

	from = len(r.model.requests())
	err = r.back.Prompt(r.ctx(), r.ws.Path, gone.ID, backend.Prompt{Text: "more"})
	if err == nil || !strings.Contains(err.Error(), "no longer available") || len(r.model.requests()) != from {
		t.Errorf("a model that is gone: %v, %d requests", err, len(r.model.requests())-from)
	}
	if _, err := r.back.SetModel(r.ctx(), r.ws.Path, gone.ID, "aaa-new"); err != nil {
		t.Fatal(err)
	}
	r.turn(gone.ID, "more")
	on("another one chosen", "aaa-new", from)
}
