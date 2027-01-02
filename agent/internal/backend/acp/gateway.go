package acp

// What an agent on Cerea's settings is held to beyond its manifest (Claude
// Code): its sessions run on the listed models only, and it asks for everything.

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

var errNoModel = errors.New("acp: that model is not one of this computer's")

func (b *Backend) sessionMeta(workspaceDir string) map[string]any {
	if b.cfg.Meta != nil {
		return b.cfg.Meta(workspaceDir)
	}
	return b.cfg.SessionMeta
}

func (b *Backend) listedModel(id string) bool {
	return id != "" && b.cfg.ModelProvider != nil && b.cfg.ModelProvider(id) != ""
}

// pinModel puts a session whose agent is on a model that is not listed (an
// agent's "default" is one of its maker's) on the one it had, or the first.
func (b *Backend) pinModel(ctx context.Context, workspaceDir string, st *sessionState) error {
	st.mu.Lock()
	configID, on, want := st.modelConfigID, st.agentModel, st.modelID
	st.mu.Unlock()
	if b.listedModel(on) && (want == "" || want == on) {
		return nil
	}
	if !b.listedModel(want) {
		want = ""
		for _, m := range b.cfg.Models() {
			want = m.ID
			break
		}
	}
	if configID == "" || want == "" {
		return errNoModel
	}
	_, err := b.SetModel(ctx, workspaceDir, st.id, want)
	return err
}

// reopen closes an idle session and opens it again, so that it reads what Meta
// says now (a model listed since it was opened).
func (b *Backend) reopen(ctx context.Context, workspaceDir string, st *sessionState) error {
	conn, err := b.currentConn()
	if err != nil {
		return err
	}
	b.loadMu.Lock()
	st.mu.Lock()
	if !st.active || st.busy || st.draining || st.rewinding || len(st.pending) > 0 {
		st.mu.Unlock()
		b.loadMu.Unlock()
		return errors.New("acp: the session is in use")
	}
	st.active = false
	st.mu.Unlock()
	callCtx, cancel := context.WithTimeout(ctx, rpcCallTimeout)
	_, err = conn.call(callCtx, "session/close", map[string]any{"sessionId": st.id})
	cancel()
	st.mu.Lock()
	if err != nil {
		st.active = true
	} else {
		st.closedAt = time.Now()
	}
	st.mu.Unlock()
	b.loadMu.Unlock()
	if err != nil {
		return fmt.Errorf("acp: session/close: %w", err)
	}
	return b.openSession(ctx, workspaceDir, st, false)
}

// internalAsk says an ask is for a tool that only looks up the agent's own tools.
func (b *Backend) internalAsk(toolCall map[string]any) bool {
	return b.cfg.AllowTools[askedTool(toolCall)]
}

// askedTool is the agent's own name for the tool of an ask, "" when it does not say.
func askedTool(toolCall map[string]any) string {
	if n := getStr(getMap(getMap(toolCall, "_meta"), "claudeCode"), "toolName"); n != "" {
		return n
	}
	return getStr(toolCall, "name")
}

// locateSearch gives a search that names no folder the one it searches, so that
// it is judged as a read of it: the workspace, or an absolute pattern itself.
func locateSearch(workspaceDir string, toolCall map[string]any) map[string]any {
	if name := askedTool(toolCall); name != "Glob" && name != "Grep" {
		return toolCall
	}
	raw := getMap(toolCall, "rawInput")
	path := getStr(raw, "path")
	if path == "" {
		path = workspaceDir
	}
	// a Glob pattern can itself leave the folder: judge what comes before its
	// first wildcard
	if p := getStr(raw, "pattern"); askedTool(toolCall) == "Glob" && p != "" {
		if i := strings.IndexAny(p, "*?[{"); i >= 0 {
			p = p[:i]
		}
		if !filepath.IsAbs(p) {
			p = path + "/" + p
		}
		path = filepath.Dir(p + "x")
	}
	out := map[string]any{}
	for k, v := range toolCall {
		out[k] = v
	}
	out["locations"] = []any{map[string]any{"path": path}}
	return out
}

// HoldsPlan says the agent's own plan mode does not hold by itself: Plan also
// refuses every change here.
func (b *Backend) HoldsPlan() bool { return b.cfg.HoldPlan }
