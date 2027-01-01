package acp

// A goose session carries the provider it was last run on, which may be one of
// the user's own (the store is theirs too). Under Cerea's settings every session
// is put on the gateway's before it runs (ADR 0180).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	"galopin/internal/backend"
)

// errNotFound is ACP's code for a session that does not exist.
const errNotFound = -32002

const errNotPinned = backend.NotSentError("This session could not be moved to Pystino's models, so nothing was sent.")

// pinProvider reads the session's provider and model, once per agent process and
// again whenever something moved them, and puts them on the gateway's. An error
// means no turn may start.
func (b *Backend) pinProvider(ctx context.Context, workspaceDir string, st *sessionState) error {
	pin := b.cfg.PinProvider
	if pin == "" {
		return nil
	}
	conn, err := b.currentConn()
	if err != nil {
		return err
	}
	st.mu.Lock()
	want := st.modelID
	st.mu.Unlock()
	if !b.gatewayModel(want) {
		if b.cfg.Models == nil {
			return errNotPinned
		}
		models := b.cfg.Models()
		if len(models) == 0 {
			return errNotPinned
		}
		want = models[0].ID
	}
	st.mu.Lock()
	checked, provider, model := st.pinnedOn == conn, st.agentProvider, st.agentModel
	st.mu.Unlock()
	if checked && provider == pin && model == want {
		return nil
	}
	if !checked {
		if err := b.pinSubagents(ctx, workspaceDir, st, conn, want); err != nil {
			b.cfg.Logf("acp: session %s: %v", st.id, err)
			return errNotPinned
		}
	}
	set := func(option, value string) error {
		callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
		defer cancel()
		raw, err := conn.call(callCtx, "session/set_config_option", map[string]any{"sessionId": st.id, "configId": option, "value": value})
		if err != nil {
			return fmt.Errorf("setting the %s: %w", option, err)
		}
		b.applyConfigResult(workspaceDir, st, raw)
		return nil
	}
	if provider != pin {
		if err := set("provider", pin); err != nil {
			b.cfg.Logf("acp: session %s: %v", st.id, err)
			return errNotPinned
		}
		model = "" // the provider brought its own
	}
	if model != want {
		if err := set("model", want); err != nil {
			b.cfg.Logf("acp: session %s: %v", st.id, err)
			return errNotPinned
		}
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	// read back: what the agent says it is on now
	if st.agentProvider != pin || st.agentModel != want {
		b.cfg.Logf("acp: session %s stayed on another provider or model", st.id)
		return errNotPinned
	}
	st.pinnedOn, st.modelID = conn, want
	return nil
}

func (b *Backend) gatewayModel(id string) bool {
	return id != "" && b.cfg.ModelProvider != nil && b.cfg.ModelProvider(id) != ""
}

// isDelegation is goose's delegate tool, by the title it gives the call: the
// name, with the recipe or agent file behind a dot when it has one.
func isDelegation(title string) bool {
	return title == "delegate" || strings.HasPrefix(title, "delegate · ")
}

// delegationArgs are the arguments of delegate that are known not to take it off
// the gateway, by themselves or once checked below. Any other is refused.
var delegationArgs = []string{"instructions", "source", "parameters", "extensions", "provider", "model", "temperature", "max_turns", "context", "working_dir", "resume"}

// delegationRefusal says why a delegate call may not run under Cerea's settings,
// "" when it may or when the call is no delegation.
func (b *Backend) delegationRefusal(st *sessionState, toolCall map[string]any) string {
	if b.cfg.PinProvider == "" || !isDelegation(getStr(toolCall, "title")) {
		return ""
	}
	in := getMap(toolCall, "rawInput")
	set := func(name string) bool { v, ok := in[name]; return ok && v != nil && v != "" }
	for _, k := range slices.Sorted(maps.Keys(in)) {
		if !slices.Contains(delegationArgs, k) && set(k) {
			return fmt.Sprintf("Cerea refused this delegation: it does not know the argument %q.", k)
		}
	}
	if set("provider") && in["provider"] != b.cfg.PinProvider {
		return "Cerea refused this delegation: it names a provider other than Pystino."
	}
	if set("resume") {
		st.mu.Lock()
		own := st.ownSubagents[getStr(in, "resume")]
		st.mu.Unlock()
		if !own {
			return "Cerea refused this delegation: only a subagent started in this session here can be continued."
		}
	}
	if set("source") {
		name := getStr(in, "source")
		st.mu.Lock()
		workspaceDir, subRecipe := st.workspaceDir, st.subRecipes[name]
		st.mu.Unlock()
		switch {
		case subRecipe:
			return fmt.Sprintf("Cerea refused this delegation: %q is a subrecipe of this session, which cannot be checked.", name)
		case b.cfg.SourceRefusal == nil:
			return "Cerea refused this delegation: recipes and agent files cannot be checked here."
		}
		if why := b.cfg.SourceRefusal(workspaceDir, name); why != "" {
			return "Cerea refused this delegation: " + why
		}
	}
	return ""
}

var subagentNotice = regexp.MustCompile(`(?m)^(?:Delegated to|Resumed) subagent (\S+)$`)

// noteDelegation keeps the subagents a session's delegate calls name, in its
// history as much as live (st.mu held). The ones a call let through here
// started, with the session asking and on the gateway, may be continued.
func (b *Backend) noteDelegation(st *sessionState, part *backend.Part) {
	if b.cfg.PinProvider == "" || !isDelegation(part.Title) && !isDelegation(part.Tool) {
		return
	}
	if why := st.refused[part.CallID]; why != "" && part.ToolStatus != backend.ToolPending && part.ToolStatus != backend.ToolRunning {
		part.ToolStatus, part.ToolError, part.Output = backend.ToolFailed, why, ""
		return
	}
	if part.ToolStatus != backend.ToolCompleted {
		return
	}
	m := subagentNotice.FindStringSubmatch(part.Output)
	if m == nil {
		return
	}
	if st.subagents == nil {
		st.subagents, st.ownSubagents = map[string]bool{}, map[string]bool{}
	}
	st.subagents[m[1]] = true
	if !st.replaying && st.letThrough[part.CallID] {
		delete(st.letThrough, part.CallID)
		if st.agentProvider == b.cfg.PinProvider && !b.modeHidden(st.modeID) {
			st.ownSubagents[m[1]] = true
		}
	}
}

// pinSubagents puts the subagents in a session's history on the gateway's and in
// the asking mode. goose runs one the history leaves unfinished at the next turn
// by itself, on what that subagent was saved with.
func (b *Backend) pinSubagents(ctx context.Context, workspaceDir string, st *sessionState, conn *rpcConn, model string) error {
	st.mu.Lock()
	var ids []string
	for id := range st.subagents {
		if !st.ownSubagents[id] {
			ids = append(ids, id)
		}
	}
	st.mu.Unlock()
	for _, id := range slices.Sorted(slices.Values(ids)) {
		if err := b.pinSubagent(ctx, workspaceDir, conn, id, model); err != nil {
			return fmt.Errorf("subagent %s: %w", id, err)
		}
	}
	return nil
}

func (b *Backend) pinSubagent(ctx context.Context, workspaceDir string, conn *rpcConn, id, model string) error {
	// its replayed history is no session of galopin's
	b.muted.Store(id, true)
	defer b.muted.Delete(id)
	var cfg sessionConfig
	call := func(timeout time.Duration, method string, params map[string]any) error {
		callCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		params["sessionId"] = id
		raw, err := conn.call(callCtx, method, params)
		var m map[string]any
		if err == nil && json.Unmarshal(raw, &m) == nil {
			if next := parseSessionConfig(m, b.cfg.ModelProvider); next.modelConfigID != "" {
				cfg = next
			}
		}
		return err
	}
	err := call(loadTimeout, "session/load", map[string]any{"cwd": workspaceDir, "mcpServers": []any{}})
	var re *rpcError
	if errors.As(err, &re) && re.Code == errNotFound {
		return nil // deleted: nothing of it can run
	}
	if err == nil && cfg.providerID != b.cfg.PinProvider {
		err = call(rpcCallTimeout, "session/set_config_option", map[string]any{"configId": "provider", "value": b.cfg.PinProvider})
		cfg.modelID = "" // the provider brought its own
	}
	if err == nil && cfg.modelID != model {
		err = call(rpcCallTimeout, "session/set_config_option", map[string]any{"configId": "model", "value": model})
	}
	if err == nil && (cfg.providerID != b.cfg.PinProvider || cfg.modelID != model) {
		err = errors.New("stayed on another provider or model")
	}
	if err == nil && b.cfg.ForceMode != "" {
		err = call(rpcCallTimeout, "session/set_mode", map[string]any{"modeId": b.cfg.ForceMode})
	}
	return err
}

// subRecipeNames are the subrecipes of the recipe a loaded session carries (goose's
// _meta.recipe), which delegate reaches by name before any file.
func subRecipeNames(loaded map[string]any) map[string]bool {
	names := map[string]bool{}
	for _, r := range asMaps(getSlice(getMap(getMap(loaded, "_meta"), "recipe"), "sub_recipes")) {
		names[getStr(r, "name")] = true
	}
	return names
}
