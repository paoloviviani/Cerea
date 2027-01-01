package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/decide"
	"galopin/internal/mockllm"
)

func TestVibeConfigNamesTheUsersSkillFolders(t *testing.T) {
	user, custom := t.TempDir(), t.TempDir()
	t.Setenv("HOME", user)
	write := func(vibeHome string) string {
		t.Helper()
		t.Setenv("VIBE_HOME", vibeHome)
		home := filepath.Join(t.TempDir(), "vibe")
		if err := writeVibeEngineConfigWith(home, &credentials{ShimPort: 1, ShimSecret: "s"}, []gatewayModel{{ID: "a", ContextWindow: 50000}}, usualVibeOwn(false), false); err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(filepath.Join(home, "config.toml"))
		top, _, _ := strings.Cut(string(b), "\n[")
		return top
	}
	dirs := []string{filepath.Join(user, ".agents", "skills"), filepath.Join(user, ".claude", "skills")}
	for vibeHome, own := range map[string]string{"": filepath.Join(user, ".vibe"), custom: custom, "~/v": filepath.Join(user, "v")} {
		want := "skill_paths = " + tomlStrings(append(dirs[:2:2], filepath.Join(own, "skills"))) + "\n"
		if got := write(vibeHome); !strings.Contains(got+"\n", want) {
			t.Errorf("VIBE_HOME=%q: no %q before the first table:\n%s", vibeHome, want, got)
		}
	}
	t.Setenv("HOME", "")
	if got := write(""); strings.Contains(got, "skill_paths") {
		t.Errorf("no home directory, yet:\n%s", got)
	}
}

// Vibe offers the user's skills from all three folders, and none of a repository's.
func TestVibeEngineSeesTheUsersSkills(t *testing.T) {
	r := newVibeRig(t) // the rig's HOME is a temporary one, and VIBE_HOME is unset
	user := os.Getenv("HOME")
	skill := func(root, dir, name string) {
		t.Helper()
		d := filepath.Join(root, dir, "skills", name)
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		body := "---\nname: " + name + "\ndescription: marker-" + name + "\n---\nDo it.\n"
		if err := os.WriteFile(filepath.Join(d, "SKILL.md"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range []string{".agents", ".claude", ".vibe"} {
		skill(user, dir, "mine"+dir[1:])
		skill(r.work, dir, "repo"+dir[1:])
	}
	ctx := context.Background()
	r.scenario(mockllm.Scenario{Content: []string{"ok"}, FinishReason: "stop"})
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "skills"})
	if err != nil {
		t.Fatal(err)
	}
	r.turn(sess.ID, "skills-probe", backend.DecisionOnce)
	var sent strings.Builder
	for _, q := range r.requestLog() {
		sent.WriteString(strings.Join(q.Prompts, "\n"))
	}
	for _, dir := range []string{"agents", "claude", "vibe"} {
		if !strings.Contains(sent.String(), "marker-mine"+dir) {
			t.Errorf("the user's ~/.%s skill is not offered", dir)
		}
		if strings.Contains(sent.String(), "marker-repo"+dir) {
			t.Errorf("the repository's .%s skill is offered", dir)
		}
	}
}

// A file bundled with a skill in ~/.vibe/skills can be read: Vibe's ask for it
// classifies as a read that galopin's floor lets through, and the file reaches
// the model. An edit of the same file stays refused.
func TestVibeEngineReadsAFileBundledWithASkill(t *testing.T) {
	r := newVibeRig(t) // the rig's HOME is a temporary one, and VIBE_HOME is unset
	user := os.Getenv("HOME")
	dir := filepath.Join(user, ".vibe", "skills", "pdf")
	bundled := filepath.Join(dir, "reference.md")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for f, body := range map[string]string{
		filepath.Join(dir, "SKILL.md"): "---\nname: pdf\ndescription: pdf help\n---\nRead reference.md.\n",
		bundled:                        "bundled-reference-7391\n",
	} {
		if err := os.WriteFile(f, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	sess, err := r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "bundled"})
	if err != nil {
		t.Fatal(err)
	}
	args, _ := json.Marshal(map[string]string{"path": bundled})
	r.scenario(mockllm.Scenario{
		ToolCalls:    []mockllm.ToolCall{{ID: "call_r", Name: "read_file", Arguments: string(args)}},
		FinishReason: "tool_calls",
		Routes:       []mockllm.Route{{Contains: "bundled-reference-7391", Scenario: mockllm.Scenario{Content: []string{"read it"}, FinishReason: "stop"}}},
	})
	asks, reply := r.turn(sess.ID, "read the reference", backend.DecisionOnce)
	if len(asks) == 0 {
		t.Fatalf("read_file ran without asking (reply %q)", reply)
	}
	protected := decide.NewProtected(user, r.stateDir, vibeHomeFor(r.credsPath))
	req := (&machine{engines: enginesOf(r.b)}).askRequest(r.work, asks[0])
	if req.Key != "read" || !slices.Contains(req.Patterns, bundled) {
		t.Fatalf("ask = %q %v, want a read of %s", req.Key, req.Patterns, bundled)
	}
	if d, hit := protected.OwnHit(req); hit {
		t.Errorf("the read is refused as galopin's own (%s)", d)
	}
	if d, hit := protected.SecretHit(req); hit {
		t.Errorf("the read is a secrets ask (%s)", d)
	}
	req.Key = "edit"
	if _, hit := protected.OwnHit(req); !hit {
		t.Error("an edit of the same file is not refused")
	}
	if !strings.Contains(reply, "read it") {
		t.Errorf("the file did not reach the model (reply %q)", reply)
	}
}
