package acp

// A goose session carries the provider it was last run on, which may be one of
// the user's own (the store is theirs too). Under Cerea's settings every session
// is put on the gateway's before it runs (ADR 0180).

import (
	"context"
	"fmt"
	"strings"

	"galopin/internal/backend"
)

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

// otherProvider says a delegation would leave the gateway: it names a provider,
// or a recipe or agent file, which can name one of its own.
func (b *Backend) otherProvider(toolCall map[string]any) bool {
	if b.cfg.PinProvider == "" || !isDelegation(getStr(toolCall, "title")) {
		return false
	}
	in := getMap(toolCall, "rawInput")
	p := getStr(in, "provider")
	return p != "" && p != b.cfg.PinProvider || getStr(in, "source") != ""
}
