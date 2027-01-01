package acp

// A goose session carries the provider it was last run on, which may be one of
// the user's own (the store is theirs too). Under Cerea's settings every session
// is put on the gateway's and in the asking mode before it is loaded, and again
// checked before it runs (ADR 0180). goose may resume a turn while it loads.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"

	"galopin/internal/backend"
)

// errNotFound is ACP's code for a session that does not exist.
const errNotFound = -32002

const errNotPinned = backend.NotSentError("This session could not be moved to Pystino's models, so nothing was sent.")

// Why a stored session is not loaded.
const (
	errNotPrepared = backend.NotSentError("This session cannot be opened here: it could not be moved to Pystino's models and the asking mode first.")
	errOwnCommands = backend.NotSentError("This session cannot be opened here: its recipe brings extensions that run a command as soon as it opens. Continue it in the terminal.")
	errOwnRetry    = backend.NotSentError("This session cannot be opened here: its recipe runs shell commands by itself, and a turn is waiting to resume. Continue it in the terminal.")
)

// retryRefusal is why a turn of a session whose recipe checks its own work does
// not run: goose runs those commands without asking.
const retryRefusal = "This session has a recipe that runs shell commands by itself, without asking, so it cannot be continued here. Continue it in the terminal."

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
	refusal := st.turnRefusal
	st.mu.Unlock()
	if refusal != "" {
		return backend.NotSentError(refusal)
	}
	want := b.wantModel(st)
	if want == "" {
		return errNotPinned
	}
	st.mu.Lock()
	checked, provider, model := st.pinnedOn == conn, st.agentProvider, st.agentModel
	st.mu.Unlock()
	if checked && provider == pin && model == want {
		return nil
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

// wantModel is the gateway model a session runs on: its own when that is one,
// else the first; "" when there is none.
func (b *Backend) wantModel(st *sessionState) string {
	st.mu.Lock()
	id := st.modelID
	st.mu.Unlock()
	if b.gatewayModel(id) {
		return id
	}
	if b.cfg.Models != nil {
		if models := b.cfg.Models(); len(models) > 0 {
			return models[0].ID
		}
	}
	return ""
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
// the gateway, by themselves or once checked below. Any other is refused, and so
// is a source: a recipe or agent file can name a provider and run commands.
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
		return "Cerea refused this delegation: under Cerea's settings goose can hand work to a subagent with instructions, not with a recipe or agent file."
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
	if st.ownSubagents == nil {
		st.ownSubagents = map[string]bool{}
	}
	if !st.replaying && st.letThrough[part.CallID] {
		delete(st.letThrough, part.CallID)
		if st.agentProvider == b.cfg.PinProvider && !b.modeHidden(st.modeID) {
			st.ownSubagents[m[1]] = true
		}
	}
}

// storedSession is what goose's export says of a session, read without loading it.
type storedSession struct {
	Recipe *struct {
		Retry      any `json:"retry"`
		Extensions []struct {
			Type string `json:"type"`
		} `json:"extensions"`
	} `json:"recipe"`
	Conversation []struct {
		Content []struct {
			Type string `json:"type"`
			ID   string `json:"id"`
			Data struct {
				ActionType string `json:"actionType"`
				ID         string `json:"id"`
			} `json:"data"`
			ToolResult struct {
				Value struct {
					Meta struct {
						Subagent string `json:"subagent_session_id"`
					} `json:"_meta"`
				} `json:"value"`
			} `json:"toolResult"`
		} `json:"content"`
	} `json:"conversation"`
}

// subagents are the ids goose itself would run again from this history.
func (s storedSession) subagents() (ids []string) {
	for _, m := range s.Conversation {
		for _, c := range m.Content {
			if id := c.ToolResult.Value.Meta.Subagent; id != "" {
				ids = append(ids, id)
			}
		}
	}
	return ids
}

// waiting says a tool call asked to be approved and has no result: goose resumes
// that turn as the session loads.
func (s storedSession) waiting() bool {
	asked := map[string]bool{}
	for _, m := range s.Conversation {
		for _, c := range m.Content {
			switch {
			case c.Type == "actionRequired" && c.Data.ActionType == "toolConfirmation":
				asked[c.Data.ID] = true
			case c.Type == "toolResponse":
				delete(asked, c.ID)
			}
		}
	}
	return len(asked) > 0
}

// ownCommands says the recipe brings an extension that is a program of its own,
// which starts when the session is opened.
func (s storedSession) ownCommands() bool {
	if s.Recipe == nil {
		return false
	}
	for _, e := range s.Recipe.Extensions {
		if e.Type == "stdio" || e.Type == "inline_python" {
			return true
		}
	}
	return false
}

// export reads a stored session; found is false for one that does not exist.
func (b *Backend) export(ctx context.Context, conn *rpcConn, id string) (s storedSession, found bool, err error) {
	callCtx, cancel := context.WithTimeout(ctx, loadTimeout)
	defer cancel()
	raw, err := conn.call(callCtx, "_goose/unstable/session/export", map[string]any{"sessionId": id})
	var re *rpcError
	if errors.As(err, &re) && (re.Code == errNotFound || strings.Contains(re.text(), "Session not found")) {
		return s, false, nil
	}
	if err != nil {
		return s, false, fmt.Errorf("reading it: %w", err)
	}
	var out struct {
		Data string `json:"data"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return s, false, fmt.Errorf("reading it: %w", err)
	}
	if err := json.Unmarshal([]byte(out.Data), &s); err != nil {
		return s, false, fmt.Errorf("reading it: %w", err)
	}
	return s, true, nil
}

// prepareLoad puts a stored session and the subagents in its history on the
// gateway's provider and in the asking mode, before it is loaded: goose may
// resume a turn as it loads, and runs an unfinished subagent at the next one,
// on what each was saved with. The subagents are not loaded, so that each keeps
// its folder. An error means: do not load.
func (b *Backend) prepareLoad(ctx context.Context, workspaceDir string, st *sessionState, conn *rpcConn) error {
	if b.cfg.PinProvider == "" {
		return nil
	}
	refuse := func(id string, err error) error {
		b.cfg.Logf("acp: session %s: not loaded: %s: %v", st.id, id, err)
		return errNotPrepared
	}
	var (
		ids              []string // the session first
		retry, waitingOn bool
		seen             = map[string]bool{}
	)
	for next := []string{st.id}; len(next) > 0; next = next[1:] {
		id := next[0]
		if seen[id] {
			continue
		}
		seen[id] = true
		s, found, err := b.export(ctx, conn, id)
		if err != nil {
			return refuse(id, err)
		}
		if !found {
			continue // deleted: nothing of it can run
		}
		if s.ownCommands() {
			return errOwnCommands
		}
		retry = retry || s.Recipe != nil && s.Recipe.Retry != nil
		if id == st.id {
			waitingOn = s.waiting()
		}
		ids, next = append(ids, id), append(next, s.subagents()...)
	}
	if retry && waitingOn {
		return errOwnRetry
	}
	want := b.wantModel(st)
	if want == "" {
		return errNotPinned
	}
	for _, id := range ids {
		if err := b.prepare(ctx, conn, id, id != st.id, want); err != nil {
			return refuse(id, err)
		}
	}
	st.mu.Lock()
	st.turnRefusal = ""
	if retry {
		st.turnRefusal = retryRefusal
	}
	st.mu.Unlock()
	return nil
}

// prepare sets one stored session's provider and asking mode, and a subagent's
// model too (the session's own is set once it is loaded, pinProvider).
func (b *Backend) prepare(ctx context.Context, conn *rpcConn, id string, subagent bool, model string) error {
	if subagent { // what goose says of it is of no session of galopin's
		b.muted.Store(id, true)
		defer b.muted.Delete(id)
	}
	var cfg sessionConfig
	call := func(method string, params map[string]any) error {
		// goose opens the session for the first of these, starting what it has saved
		callCtx, cancel := context.WithTimeout(ctx, loadTimeout)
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
	if err := call("session/set_config_option", map[string]any{"configId": "provider", "value": b.cfg.PinProvider}); err != nil {
		return fmt.Errorf("setting the provider: %w", err)
	}
	if subagent && cfg.modelID != model {
		if err := call("session/set_config_option", map[string]any{"configId": "model", "value": model}); err != nil {
			return fmt.Errorf("setting the model: %w", err)
		}
	}
	if cfg.providerID != b.cfg.PinProvider || subagent && cfg.modelID != model {
		return errors.New("stayed on another provider or model")
	}
	if b.cfg.ForceMode != "" {
		if err := call("session/set_mode", map[string]any{"modeId": b.cfg.ForceMode}); err != nil {
			return fmt.Errorf("setting the mode: %w", err)
		}
	}
	return nil
}
