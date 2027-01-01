package opencode

// opencode on the user's own setup (ADR 0180): the user's config, keys, models,
// rules, skills and MCP servers, as if started in a terminal. galopin adds only
// what gives a session its tools and skill, offers the gateway's provider, and
// keeps the permission plugin, which here asks for nothing except in a session
// on Plan.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"galopin/internal/fsutil"
	"galopin/internal/permrules"
)

// planFile lists the sessions on Plan, for the permission plugin ("" under
// Cerea's settings, where it always asks).
func planFile(cfg Config) string {
	if !cfg.UserSetup || cfg.StateDir == "" {
		return ""
	}
	path, err := filepath.Abs(filepath.Join(cfg.StateDir, "opencode-plan.json"))
	if err != nil {
		return ""
	}
	return path
}

// writePlanFile writes the sessions on Plan (no-op under Cerea's settings). A
// write that fails is an error for the caller: a session must not be taken to
// be on Plan when the plugin cannot know it.
func (b *Backend) writePlanFile() error {
	path := planFile(b.cfg)
	if path == "" {
		return nil
	}
	b.overlayMu.Lock()
	ids := []string{}
	for id, o := range b.overlay {
		if b.inForce(o).Mode == permrules.Deny {
			ids = append(ids, id)
		}
	}
	b.overlayMu.Unlock()
	sort.Strings(ids)
	body, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	return fsutil.WriteFileAtomic(path, body, 0o600)
}

// held says galopin holds a session to asking: always under Cerea's settings,
// and on the user's own setup only on Plan.
func (b *Backend) held(sessionID string) bool {
	return b.cfg.Permissions != nil && (!b.cfg.UserSetup || sessionID != "" && b.PermissionMode(sessionID) == permrules.Deny)
}

// anyHeld says some session is held to asking.
func (b *Backend) anyHeld() bool {
	if !b.cfg.UserSetup {
		return b.cfg.Permissions != nil
	}
	b.overlayMu.Lock()
	defer b.overlayMu.Unlock()
	for _, o := range b.overlay {
		if b.inForce(o).Mode == permrules.Deny {
			return true
		}
	}
	return false
}

// userEnv is childEnv on the user's own setup.
func userEnv(cfg Config, env []string) ([]string, error) {
	// What the user set in their environment stays, their inline config too:
	// ours is merged over it and only adds.
	content := map[string]any{}
	env = slices.DeleteFunc(env, func(kv string) bool {
		body, ok := strings.CutPrefix(kv, "OPENCODE_CONFIG_CONTENT=")
		if ok && body != "" {
			if err := json.Unmarshal([]byte(body), &content); err != nil {
				cfg.Logf("opencode: OPENCODE_CONFIG_CONTENT in the environment is not JSON and is left out: %v", err)
				content = map[string]any{}
			}
		}
		return ok
	})
	// A project's own setup stays off where the computer's policy keeps it off.
	if !cfg.ProjectConfig {
		env = append(env, "OPENCODE_DISABLE_PROJECT_CONFIG=1", "OPENCODE_CONFIG_PROJECT_DISABLE=1")
	}
	plugins := []any{content["plugins"]}
	skills, _ := content["skills"].([]any)
	if tools := toolsConfig(cfg.ToolsDir); tools != nil {
		plugins = append(plugins, tools["plugins"])
		more, _ := tools["skills"].([]any)
		skills = append(skills, more...)
	}
	if cfg.Permissions != nil {
		dir, err := writeFloorPlugin(cfg)
		if err != nil {
			return nil, err
		}
		plugins = append(plugins, []any{map[string]any{"package": dir}})
	}
	if joined := joinPlugins(plugins...); joined != nil {
		content["plugins"] = joined
	}
	if len(skills) > 0 {
		content["skills"] = skills
	}
	if provider := offeredProvider(cfg.OfferConfig); provider != nil {
		content = mergeConfig(content, map[string]any{"provider": map[string]any{gatewayProviderID: provider}})
	}
	// An option turned off on the computer stays off.
	if !cfg.BackgroundSubagents {
		rules, _ := content["permissions"].([]any)
		content["permissions"] = append(rules, map[string]any{"action": "subagent", "resource": "*", "effect": "deny"})
	}
	body, err := json.Marshal(content)
	if err != nil {
		return nil, fmt.Errorf("building opencode's added config: %w", err)
	}
	return append(env, "OPENCODE_CONFIG_CONTENT="+string(body)), nil
}

// offeredProvider is the gateway's provider block of galopin's own config, nil
// when there is none to offer.
func offeredProvider(path string) map[string]any {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var cfg struct {
		Provider map[string]map[string]any `json:"provider"`
	}
	if json.Unmarshal(raw, &cfg) != nil {
		return nil
	}
	return cfg.Provider[gatewayProviderID]
}

// forceGateway limits a config content to the gateway's provider, on top of a
// config that keeps opencode's own (the administrator turned them off).
func forceGateway(content map[string]any) {
	content["enabled_providers"] = []string{gatewayProviderID}
	model, _ := content["model"].(string)
	if !strings.HasPrefix(model, gatewayProviderID+"/") {
		delete(content, "model")
		delete(content, "small_model")
		if id := firstGatewayModel(content); id != "" {
			content["model"], content["small_model"] = gatewayProviderID+"/"+id, gatewayProviderID+"/"+id
		}
	}
}
