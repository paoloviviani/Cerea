package opencode

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"galopin/internal/permrules"
)

const gatewayOnlyConfig = `{"enabled_providers":["pystino"],"provider":{"pystino":{"options":{"baseURL":"http://127.0.0.1:1/v1","apiKey":"s"},"models":{"qwen":{}}}}}`

const ownKeptConfig = `{"provider":{"pystino":{"options":{"baseURL":"http://127.0.0.1:1/v1","apiKey":"s"},"models":{"qwen":{}}}}}`

func envValue(env []string, name string) (string, bool) {
	for i := len(env) - 1; i >= 0; i-- {
		if v, ok := strings.CutPrefix(env[i], name+"="); ok {
			return v, true
		}
	}
	return "", false
}

func contentOf(t *testing.T, cfg Config) (map[string]any, []string) {
	t.Helper()
	env, err := childEnv(cfg)
	if err != nil {
		t.Fatal(err)
	}
	body, ok := envValue(env, "OPENCODE_CONFIG_CONTENT")
	if !ok {
		t.Fatal("no content")
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(body), &out); err != nil {
		t.Fatal(err)
	}
	return out, env
}

// On the user's own setup opencode gets no provider limit, no model and no rule
// that makes it ask: only the gateway's provider beside theirs, and what they
// had turned off.
func TestUserSetupOnlyAdds(t *testing.T) {
	dir := t.TempDir()
	offer := filepath.Join(dir, "offer.json")
	if err := os.WriteFile(offer, []byte(gatewayOnlyConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := Config{
		UserSetup: true, OfferConfig: offer, StateDir: dir, ProjectConfig: true, BackgroundSubagents: true,
		Permissions: func() permrules.Layers { return permrules.Layers{} },
		Env:         []string{"ANTHROPIC_API_KEY=k", `OPENCODE_CONFIG_CONTENT={"theme":"mine"}`},
	}
	content, env := contentOf(t, cfg)
	for _, key := range []string{"enabled_providers", "model", "small_model", "permissions", "agents", "automations"} {
		if _, ok := content[key]; ok {
			t.Errorf("%s is set", key)
		}
	}
	if content["theme"] != "mine" {
		t.Error("the user's own inline config was dropped")
	}
	file, _ := envValue(env, "OPENCODE_CONFIG")
	var offered map[string]map[string]any
	if body, err := os.ReadFile(file); err != nil || json.Unmarshal(body, &offered) != nil || len(offered) != 1 || offered["provider"]["pystino"] == nil {
		t.Errorf("the config file added holds %v (%v), want the gateway's provider alone", offered, err)
	}
	// A project's config wins over the file, not over the added config: where the
	// requests go is there.
	pinned, _ := content["provider"].(map[string]any)["pystino"].(map[string]any)
	if inFile, _ := offered["provider"]["pystino"].(map[string]any); pinned["options"] == nil || pinned["models"] != nil || inFile["options"] != nil || inFile["models"] == nil {
		t.Errorf("added config %v, file %v: want the address in the first, the models in the second", pinned, offered)
	}
	if v, _ := envValue(env, "ANTHROPIC_API_KEY"); v != "k" {
		t.Error("their key was stripped")
	}
	if _, ok := envValue(env, "OPENCODE_DISABLE_PROJECT_CONFIG"); ok {
		t.Error("project config is off")
	}
	// A config file the user names stays theirs.
	cfg.Env = []string{"OPENCODE_CONFIG=/theirs.json"}
	content, env = contentOf(t, cfg)
	if v, _ := envValue(env, "OPENCODE_CONFIG"); v != "/theirs.json" || content["provider"].(map[string]any)["pystino"] == nil {
		t.Errorf("OPENCODE_CONFIG = %q, provider %v", v, content["provider"])
	}
	cfg.BackgroundSubagents = false
	content, _ = contentOf(t, cfg)
	if body, _ := json.Marshal(content["permissions"]); !strings.Contains(string(body), `"subagent"`) {
		t.Errorf("subagents are not denied: %s", body)
	}
}

// A computer paired with opencode's own providers is limited to the gateway's
// once Cerea says no, over a config that does not limit it.
func TestForceGatewayOverAConfigThatKeepsOwnProviders(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "opencode.json")
	if err := os.WriteFile(path, []byte(ownKeptConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, project := range []bool{true, false} {
		cfg := Config{ConfigPath: path, ForceGateway: true, ProjectConfig: project, UnpinnedProject: true, StateDir: dir,
			Permissions: func() permrules.Layers { return permrules.Layers{} }, Env: []string{}}
		content, _ := contentOf(t, cfg)
		list, _ := content["enabled_providers"].([]any)
		if !slices.Equal(list, []any{"pystino"}) || content["model"] != "pystino/qwen" {
			t.Errorf("project %v: providers %v, model %v", project, list, content["model"])
		}
	}
}

// The plan file lists the sessions on Plan, and only they are held.
func TestPlanFileOnTheUsersSetup(t *testing.T) {
	dir := t.TempDir()
	b := New(Config{UserSetup: true, StateDir: dir, Permissions: func() permrules.Layers { return permrules.Layers{} }})
	if b.held("a") || b.anyHeld() {
		t.Error("held before any Plan")
	}
	if err := b.setOverlay("a", sessionOverlay{Selector: permrules.Selector{Mode: permrules.Deny}}); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(planFile(b.cfg))
	if err != nil || string(raw) != `["a"]` {
		t.Fatalf("plan file %q, %v", raw, err)
	}
	if !b.held("a") || b.held("b") || !b.anyHeld() {
		t.Error("only the session on Plan is held")
	}
}

// On the user's own setup the plan agent is Plan: held, in the plugin's list, and
// not lifted by another word.
func TestOwnSetupPlanAgentIsHeld(t *testing.T) {
	b := New(Config{UserSetup: true, StateDir: t.TempDir(), Permissions: func() permrules.Layers { return permrules.Layers{} }})
	if _, err := b.SetMode(context.Background(), "", "s1", "plan"); err != nil {
		t.Logf("reading the session back: %v", err) // no server
	}
	if err := b.SetPermissionMode(context.Background(), "", "s1", permrules.Ask); err != nil {
		t.Fatal(err)
	}
	if !b.held("s1") || !b.anyHeld() || b.PermissionMode("s1") != permrules.Deny {
		t.Errorf("held=%v mode=%v", b.held("s1"), b.PermissionMode("s1"))
	}
	body, err := os.ReadFile(planFile(b.cfg))
	if err != nil || string(body) != `["s1"]` {
		t.Errorf("the plugin's list = %s, %v", body, err)
	}
}
