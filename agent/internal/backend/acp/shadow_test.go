package acp

import (
	"context"
	"encoding/json"
	"testing"

	"galopin/internal/backend"
)

// A server of the agent's own settings is replaced by name, or taken out of the
// session once open.
func TestTheUsersServersAreKeptOutOfASession(t *testing.T) {
	var removed []string
	b, fa := newTestBackendCfg(t, true, func(c *Config) {
		c.Shadow = func() (string, string) { return "cerea", "http://127.0.0.1:1/none" }
		c.DropExtension = func(url string) bool { return url == "http://127.0.0.1:1/ours" }
	}, func(fa *fakeAgent) {
		fa.hook = func(fa *fakeAgent, id json.RawMessage, method string, params map[string]any) bool {
			ext := func(key, url string) map[string]any {
				return map[string]any{"extensionKey": key, "extension": map[string]any{"server": map[string]any{"url": url}}}
			}
			switch method {
			case "_goose/unstable/session/extensions/list":
				fa.respond(id, map[string]any{"extensions": []any{ext("mine", "http://127.0.0.1:1/theirs"), ext("cerea", "http://127.0.0.1:1/ours")}})
			case "_goose/unstable/session/extensions/remove":
				removed = append(removed, getStr(params, "sessionId")+" "+getStr(params, "extensionKey"))
				fa.respond(id, map[string]any{})
			default:
				return false
			}
			return true
		}
	})
	s, err := b.CreateSession(context.Background(), "/w", backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	servers := getSlice(fa.called("session/new")[0], "mcpServers")
	if m := asMaps(servers); len(m) != 1 || getStr(m[0], "name") != "cerea" || getStr(m[0], "url") != "http://127.0.0.1:1/none" {
		t.Errorf("mcpServers = %v", servers)
	}
	if len(removed) != 1 || removed[0] != s.ID+" cerea" {
		t.Errorf("removed = %q", removed)
	}
}
