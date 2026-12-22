package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"galopin/internal/link"
)

// A session's Cerea connectors on the run's own MCP endpoint (ADR 0166 step 4;
// PROTOCOL.md §5 "Run tools"). With a Cerea that offers the `tools` family (it
// does to a galopin whose hello says `runTools`), a `cerea:` connector_call goes
// to POST /api/v2/runs/<run>/mcp on Cerea's origin, over the MCP Go SDK, with a
// short-lived token from the tools.token call in its Authorization header.
// connector_list still asks connector.list, and `local:` connectors never leave
// the machine. Against an older Cerea the call is connector.call, as before.

const (
	toolsFamily = "tools"
	// runTokenMargin is how long before its end a token is replaced.
	runTokenMargin = time.Minute
	// runKindMeta names, on a failed result, what kind of failure it is.
	runKindMeta = "cerea/kind"
)

type runToken struct {
	Token            string `json:"token"`
	RunID            string `json:"runId"`
	ExpiresInSeconds int    `json:"expiresInSeconds"`
	until            time.Time
}

// runToolName is the endpoint's name for one connector's tool: the connector id
// with `%` and `/` escaped, `/`, the tool (runToolName in Cerea's agentRunTools.ts).
func runToolName(connector, tool string) string {
	return strings.ReplaceAll(strings.ReplaceAll(connector, "%", "%25"), "/", "%2F") + "/" + tool
}

// usesRunTools is whether this Cerea serves the endpoint to this machine.
func (at *agentTools) usesRunTools() bool {
	mcalls := at.machineCalls()
	return mcalls != nil && mcalls.Supports(toolsFamily) && at.mc.xfer != nil && at.mc.xfer.Origin != ""
}

// toolsCall is one tools.<op> machine call, its failures refusals the model can read.
func (at *agentTools) toolsCall(ctx context.Context, tc *toolCaller, op string, args any) (json.RawMessage, error) {
	mcalls := at.machineCalls()
	if mcalls == nil {
		return nil, refuse("Cerea is not reachable from this machine right now; try again later")
	}
	res, operr := mcalls.Call(ctx, link.Call{
		Op: toolsFamily + "." + op, SessionID: tc.session.ID, RootSessionID: at.mc.mat.RootOf(tc.session.ID),
		Caller: at.callerFacts(tc), Args: args,
	})
	if operr != nil {
		if operr.Code == "unavailable" {
			return nil, refuse("Cerea could not do that right now (%s); try again later", operr.Message)
		}
		return nil, refuse("%s", operr.Message)
	}
	return res, nil
}

// runTokenLock is the session's lock for asking a new token: callers that
// find the held one spent wait for one renewal and share it.
func (at *agentTools) runTokenLock(session string) *sync.Mutex {
	at.mu.Lock()
	defer at.mu.Unlock()
	if at.runTokenLocks == nil {
		at.runTokenLocks = map[string]*sync.Mutex{}
	}
	if at.runTokenLocks[session] == nil {
		at.runTokenLocks[session] = &sync.Mutex{}
	}
	return at.runTokenLocks[session]
}

// runTokenFor is the session's token: the one held while it has more than
// runTokenMargin left, else a new one. stale names a token Cerea refused, which
// is not handed out again.
func (at *agentTools) runTokenFor(ctx context.Context, tc *toolCaller, stale string) (runToken, error) {
	renewing := at.runTokenLock(tc.session.ID)
	renewing.Lock()
	defer renewing.Unlock()
	at.mu.Lock()
	held, ok := at.runTokens[tc.session.ID]
	at.mu.Unlock()
	if ok && held.Token != stale && at.now().Before(held.until.Add(-runTokenMargin)) {
		return held, nil
	}
	asked := at.now()
	raw, err := at.toolsCall(ctx, tc, "token", map[string]any{"sessionId": tc.session.ID})
	if err != nil {
		return runToken{}, err
	}
	var t runToken
	if json.Unmarshal(raw, &t) != nil || t.Token == "" || t.RunID == "" {
		return runToken{}, refuse("Cerea's answer was not readable")
	}
	t.until = asked.Add(time.Duration(t.ExpiresInSeconds) * time.Second)
	at.mu.Lock()
	defer at.mu.Unlock()
	if at.runTokens == nil {
		at.runTokens = map[string]runToken{}
	}
	for session, old := range at.runTokens {
		if asked.After(old.until) {
			delete(at.runTokens, session)
		}
	}
	at.runTokens[tc.session.ID] = t
	return t, nil
}

// runBearer adds the run token and notes a refusal of it.
type runBearer struct {
	base    http.RoundTripper
	token   string
	refused atomic.Bool
}

func (b *runBearer) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(req.Context())
	req.Header.Set("Authorization", "Bearer "+b.token)
	res, err := b.base.RoundTrip(req)
	if err == nil && res.StatusCode == http.StatusUnauthorized {
		b.refused.Store(true)
	}
	return res, err
}

var errRunTokenRefused = errors.New("the run token was refused")

func (at *agentTools) postRunTool(ctx context.Context, t runToken, name string, args json.RawMessage) (*mcp.CallToolResult, error) {
	origin, err := url.Parse(at.mc.xfer.Origin)
	if err != nil {
		return nil, err
	}
	base := http.DefaultTransport
	if h := at.mc.xfer.HTTP; h != nil && h.Transport != nil {
		base = h.Transport
	}
	bearer := &runBearer{base: base, token: t.Token}
	// The token never follows a redirect off the origin galopin was enrolled with.
	httpClient := &http.Client{Transport: bearer, CheckRedirect: sameOriginRedirects(origin)}
	client := mcp.NewClient(&mcp.Implementation{Name: "galopin", Version: agentVersion}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   at.mc.xfer.Origin + "/api/v2/runs/" + url.PathEscape(t.RunID) + "/mcp",
		HTTPClient: httpClient, MaxRetries: -1, DisableStandaloneSSE: true,
	}, nil)
	var res *mcp.CallToolResult
	if err == nil {
		defer func() { _ = session.Close() }()
		res, err = session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
	}
	if err != nil && bearer.refused.Load() {
		return nil, errRunTokenRefused
	}
	return res, err
}

// runToolCall runs one Cerea connector's tool on the run's endpoint and answers
// as connector.call does: the text, and whether the tool itself reported an
// error. A refused token is renewed once: Cerea refuses it before anything runs,
// so the second try cannot run the tool twice.
func (at *agentTools) runToolCall(ctx context.Context, tc *toolCaller, connector, tool string, args json.RawMessage) (string, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, connectorCallLimit)
	defer cancel()
	stale := ""
	for attempt := 0; ; attempt++ {
		t, err := at.runTokenFor(ctx, tc, stale)
		if err != nil {
			return "", false, err
		}
		res, err := at.postRunTool(ctx, t, runToolName(connector, tool), args)
		if errors.Is(err, errRunTokenRefused) && attempt == 0 {
			stale = t.Token
			continue
		}
		if err != nil {
			// The transport's own words can carry the address, never the token.
			return "", false, refuse("Cerea could not do that right now (%s); try again later", clipRunes(err.Error(), 300))
		}
		var text strings.Builder
		for _, c := range res.Content {
			if tx, ok := c.(*mcp.TextContent); ok {
				text.WriteString(tx.Text)
			}
		}
		if !res.IsError {
			return text.String(), false, nil
		}
		switch kind, _ := res.Meta[runKindMeta].(string); kind {
		case "", "failed":
			return text.String(), true, nil
		case "unavailable":
			return "", false, refuse("Cerea could not do that right now (%s); try again later", text.String())
		default:
			return "", false, refuse("%s", text.String())
		}
	}
}
