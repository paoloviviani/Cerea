package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	"galopin/internal/decide"
	"galopin/internal/policy"
)

// acpRules is the rule backend with the ACP adapter's reading of an ask.
type acpRules struct{ *ruleBackend }

func (acpRules) NormalizeAsk(req backend.PermissionRequest) (string, []string) {
	return (&backendacp.Backend{}).NormalizeAsk(req)
}

// An ACP ask is named by the engine's word for the call (fetch, execute) and decided on
// galopin's key (webfetch, bash): "always" is stored under the key, so it is not asked again.
func TestAlwaysOnAnACPAskIsNotAskedAgain(t *testing.T) {
	ask := func(id, tool, kind, command string, paths ...string) backend.PermissionRequest {
		m := map[string]any{"kind": kind}
		if command != "" {
			m["command"] = command
		}
		if len(paths) > 0 {
			m["paths"] = paths
		}
		return backend.PermissionRequest{ID: id, SessionID: "s1", Tool: tool, Metadata: map[string]any{"acp": m}}
	}
	for _, c := range []struct {
		name  string
		first backend.PermissionRequest
		again backend.PermissionRequest
		want  decide.Verdict
	}{
		{"fetch", ask("1", "fetch", "fetch", "", "https://a.test/x"), ask("2", "fetch", "fetch", "", "https://a.test/x"), decide.Once},
		{"another url", ask("1", "fetch", "fetch", "", "https://a.test/x"), ask("2", "fetch", "fetch", "", "https://a.test/y"), decide.Card},
		{"command", ask("1", "execute", "execute", "go test ./..."), ask("2", "execute", "execute", "go test ./..."), decide.Once},
		{"another command", ask("1", "execute", "execute", "go test ./..."), ask("2", "execute", "execute", "go vet ./..."), decide.Card},
		{"edit", ask("1", "edit", "edit", "", "/x/a.go"), ask("2", "edit", "edit", "", "/x/a.go"), decide.Once},
		// a delete or a move is asked every time, and no "always" on an edit covers it
		{"delete", ask("1", "delete", "delete", "", "/x/a.go"), ask("2", "delete", "delete", "", "/x/a.go"), decide.Card},
		{"delete after edit", ask("1", "edit", "edit", "", "/x/a.go"), ask("2", "delete", "delete", "", "/x/a.go"), decide.Card},
		{"move after edit", ask("1", "edit", "edit", "", "/x/a.go"), ask("2", "move", "move", "", "/x/a.go"), decide.Card},
		{"another file", ask("1", "edit", "edit", "", "/x/a.go"), ask("2", "edit", "edit", "", "/x/b.go"), decide.Card},
		// one key stands for every tool of an unknown kind: nothing is stored
		{"unknown tool", ask("1", "srv__one", "other", ""), ask("2", "srv__two", "other", ""), decide.Card},
		// a line approved whole is not asked again
		{"two commands", ask("1", "execute", "execute", "cd sub && go test ./..."), ask("2", "execute", "execute", "cd sub && go test ./..."), decide.Once},
		{"pipe", ask("1", "execute", "execute", "go test ./... | tail -5"), ask("2", "execute", "execute", "go test ./... | tail -5"), decide.Once},
		{"2>&1", ask("1", "execute", "execute", "go test ./... 2>&1"), ask("2", "execute", "execute", "go test ./... 2>&1"), decide.Once},
		{"two lines", ask("1", "execute", "execute", "go vet ./...\ngo test ./..."), ask("2", "execute", "execute", "go vet ./...\ngo test ./..."), decide.Once},
		{"double spaces", ask("1", "execute", "execute", "go  test  ./..."), ask("2", "execute", "execute", "go  test  ./..."), decide.Once},
		{"question mark", ask("1", "fetch", "fetch", "", "https://a.test/?q=1"), ask("2", "fetch", "fetch", "", "https://a.test/?q=1"), decide.Once},
		{"question mark is itself", ask("1", "fetch", "fetch", "", "https://a.test?b.test/"), ask("2", "fetch", "fetch", "", "https://a.test@b.test/"), decide.Card},
		// a path beside a command is not an approval to run it
		{"command with a path", ask("1", "execute", "execute", "cat s.sh", "/x/s.sh"), ask("2", "execute", "execute", "/x/s.sh"), decide.Card},
	} {
		t.Run(c.name, func(t *testing.T) {
			mc, rb, _ := newRuleMachine(t, policy.Default())
			b := acpRules{rb}
			mc.useBack(b)
			dir, _, operr := mc.resolveSession("s1")
			if operr != nil {
				t.Fatal(operr)
			}
			inWorkspace(c.first, dir)
			inWorkspace(c.again, dir)
			first := c.first
			mc.mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{WorkspaceDir: dir, SessionID: "s1",
				Event: backend.Event{Kind: backend.EventPermissionAsked, Request: &first}})
			args, _ := json.Marshal(map[string]any{"sessionId": "s1", "requestId": "1", "decision": "always"})
			if _, operr := mc.opPermissionReply(context.Background(), args); operr != nil {
				t.Fatal(operr)
			}
			if got := mc.decideAsk(b, dir, c.again); got.Verdict != c.want {
				t.Errorf("verdict %v (%s), want %v; stored %+v", got.Verdict, got.Step, c.want, rb.Exceptions("s1"))
			}
		})
	}
}

// What could not answer the same ask again is not stored, and the audit says so.
func TestAlwaysThatWouldDoNothingIsNotStored(t *testing.T) {
	ask := func(kind string, m map[string]any) backend.PermissionRequest {
		m["kind"] = kind
		return backend.PermissionRequest{ID: "1", SessionID: "s1", Tool: kind, Metadata: map[string]any{"acp": m}}
	}
	for name, c := range map[string]struct {
		req  backend.PermissionRequest
		note string
	}{
		"an environment": {ask("execute", map[string]any{"command": "export CI='1'; go test"}), noAlwaysScope},
		"another folder": {ask("execute", map[string]any{"command": "go test", "workdir": "/elsewhere"}), noAlwaysScope},
		"a redirect":     {ask("execute", map[string]any{"command": "go test > log"}), noAlwaysScope},
		"a delete":       {ask("delete", map[string]any{"paths": []string{"a.go"}}), noAlwaysRemoval},
		"a move":         {ask("move", map[string]any{"paths": []string{"a.go"}}), noAlwaysRemoval},
	} {
		t.Run(name, func(t *testing.T) {
			mc, rb, stateDir := newRuleMachine(t, policy.Default())
			mc.useBack(acpRules{rb})
			req := c.req
			mc.mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{WorkspaceDir: "/x", SessionID: "s1",
				Event: backend.Event{Kind: backend.EventPermissionAsked, Request: &req}})
			args, _ := json.Marshal(map[string]any{"sessionId": "s1", "requestId": "1", "decision": "always"})
			if _, operr := mc.opPermissionReply(context.Background(), args); operr != nil {
				t.Fatal(operr)
			}
			if got := rb.Exceptions("s1"); len(got) != 0 {
				t.Errorf("stored %+v", got)
			}
			rows := auditRows(t, stateDir)
			if len(rows) == 0 || rows[len(rows)-1]["note"] != c.note || rows[len(rows)-1]["decision"] != "once" {
				t.Errorf("audit %v", rows)
			}
		})
	}
}

// inWorkspace moves an ask's "/x" paths into the session's real folder.
func inWorkspace(req backend.PermissionRequest, dir string) {
	paths, _ := req.Metadata["acp"].(map[string]any)["paths"].([]string)
	for i, p := range paths {
		paths[i] = strings.Replace(p, "/x", dir, 1)
	}
}
