package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"galopin/internal/backend"
	"galopin/internal/link"
	"galopin/internal/permrules"
	"galopin/internal/transfer"
)

// The run tool endpoint from the machine's side (ADR 0166 step 4): a stand-in
// Cerea hands out tokens over the link and serves the endpoint with the SDK's
// own Streamable HTTP server.

type fakeRunCerea struct {
	*fakeConnectorCerea
	mu       sync.Mutex
	minted   int
	ttl      int
	valid    map[string]bool
	executed []string // "<name> <arguments>"
	result   *mcp.CallToolResult
	tokenEr  *link.OpError
	// tokenGate, when set, holds every tools.token answer until it is closed.
	tokenGate chan struct{}
	// refuseAll makes the endpoint refuse every token.
	refuseAll bool
}

func (f *fakeRunCerea) Supports(family string) bool {
	return family == "connector" || family == "tools"
}

func (f *fakeRunCerea) Call(ctx context.Context, c link.Call) (json.RawMessage, *link.OpError) {
	if c.Op != "tools.token" {
		return f.fakeConnectorCerea.Call(ctx, c)
	}
	f.mu.Lock()
	f.got = append(f.got, c)
	wait := f.tokenGate
	f.mu.Unlock()
	if wait != nil {
		<-wait
	}
	if f.tokenEr != nil {
		return nil, f.tokenEr
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.minted++
	token := fmt.Sprintf("tok-%d", f.minted)
	f.valid[token] = true
	return json.RawMessage(fmt.Sprintf(`{"token":%q,"runId":"run1","expiresInSeconds":%d}`, token, f.ttl)), nil
}

func runRig(t *testing.T) (*coordRig, *fakeRunCerea) {
	t.Helper()
	r, fc := connectorRig(t, permrules.Allow, nil)
	f := &fakeRunCerea{fakeConnectorCerea: fc, ttl: 600, valid: map[string]bool{},
		result: &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "3 issues"}}}}
	server := mcp.NewServer(&mcp.Implementation{Name: "cerea-run-tools", Version: "1"}, nil)
	server.AddTool(&mcp.Tool{Name: "connector:abc/find", InputSchema: map[string]any{"type": "object"}},
		func(_ context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.executed = append(f.executed, req.Params.Name+" "+string(req.Params.Arguments))
			return f.result, nil
		})
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server },
		&mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		token := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
		f.mu.Lock()
		ok := f.valid[token] && !f.refuseAll
		f.mu.Unlock()
		if req.URL.Path != "/chat/api/v2/runs/run1/mcp" || req.URL.RawQuery != "" {
			http.NotFound(w, req)
			return
		}
		if !ok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		handler.ServeHTTP(w, req)
	}))
	t.Cleanup(srv.Close)
	r.mc.xfer = &transfer.Client{Origin: srv.URL + "/chat"}
	r.mc.agentTools.calls = f
	return r, f
}

func callFind(r *coordRig) (string, error) {
	return r.call("caller", "connector_call", map[string]any{"connector": "cerea:connector:abc", "tool": "find", "arguments": map[string]any{"q": "bug"}})
}

func (f *fakeRunCerea) ran() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string{}, f.executed...)
}

func TestRunToolsForwardCereaIdsToTheEndpoint(t *testing.T) {
	r, f := runRig(t)
	for i := 0; i < 2; i++ {
		if out, err := callFind(r); err != nil || out != "3 issues" {
			t.Fatalf("%q, %v", out, err)
		}
	}
	if got := f.ran(); len(got) != 2 || got[0] != `connector:abc/find {"q":"bug"}` {
		t.Fatalf("ran = %v", got)
	}
	// One token serves both calls, asked for the calling session, and no connector.call is sent.
	tok := f.calls("tools.token")
	if len(tok) != 1 || tok[0].SessionID != "caller" || tok[0].Args.(map[string]any)["sessionId"] != "caller" {
		t.Fatalf("tokens = %+v", tok)
	}
	if len(f.calls("connector.call")) != 0 {
		t.Fatalf("connector.call was sent: %+v", f.got)
	}
}

func TestRunToolsKeepLocalConnectorsOnTheMachine(t *testing.T) {
	r, f := runRig(t)
	if _, err := r.call("caller", "connector_call", map[string]any{"connector": "local:notes", "tool": "read_file", "arguments": map[string]any{"path": "x"}}); err != nil {
		t.Fatal(err)
	}
	if len(f.ran()) != 0 || len(f.calls("tools.token")) != 0 {
		t.Fatalf("a local call reached Cerea: %v %+v", f.ran(), f.got)
	}
}

func TestRunToolsRenewTheTokenBeforeItEnds(t *testing.T) {
	r, f := runRig(t)
	now := time.Now()
	r.mc.agentTools.now = func() time.Time { return now }
	mustFind := func() {
		t.Helper()
		if _, err := callFind(r); err != nil {
			t.Fatal(err)
		}
	}
	mustFind()
	now = now.Add(8 * time.Minute)
	mustFind()
	if n := len(f.calls("tools.token")); n != 1 {
		t.Fatalf("renewed early: %d tokens", n)
	}
	now = now.Add(time.Minute + time.Second) // under a minute left of the ten
	mustFind()
	if n := len(f.calls("tools.token")); n != 2 {
		t.Fatalf("%d tokens, want 2", n)
	}
}

func TestRunToolsRenewOnceWhenTheTokenIsRefused(t *testing.T) {
	r, f := runRig(t)
	if _, err := callFind(r); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	delete(f.valid, "tok-1") // revoked: the opt-in changed
	f.mu.Unlock()
	if out, err := callFind(r); err != nil || out != "3 issues" {
		t.Fatalf("%q, %v", out, err)
	}
	if n := len(f.calls("tools.token")); n != 2 || len(f.ran()) != 2 {
		t.Fatalf("%d tokens, ran %v", n, f.ran())
	}
}

func TestRunToolsGiveUpAfterASecondRefusal(t *testing.T) {
	r, f := runRig(t)
	f.refuseAll = true
	if _, err := callFind(r); err == nil || !strings.Contains(err.Error(), "the run token was refused") {
		t.Fatalf("err = %v", err)
	}
	if n := len(f.calls("tools.token")); n != 2 || len(f.ran()) != 0 {
		t.Fatalf("%d tokens, ran %v", n, f.ran())
	}
}

func TestRunToolsAskOneTokenForCallsAtOnce(t *testing.T) {
	r, f := runRig(t)
	gate := make(chan struct{})
	f.tokenGate = gate
	tc := &toolCaller{session: backend.Session{ID: "caller"}}
	var wg sync.WaitGroup
	tokens := make(chan string, 5)
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			token, err := r.mc.agentTools.runTokenFor(context.Background(), tc, "")
			if err != nil {
				t.Error(err)
			}
			tokens <- token.Token
		}()
	}
	// Time for every call to find no token held.
	time.Sleep(200 * time.Millisecond)
	close(gate)
	wg.Wait()
	close(tokens)
	for token := range tokens {
		if token != "tok-1" {
			t.Errorf("token %q, want the one minted", token)
		}
	}
	if n := len(f.calls("tools.token")); n != 1 {
		t.Fatalf("%d tokens asked, want 1", n)
	}
}

func TestRunToolsFailuresReadAsConnectorCallDoes(t *testing.T) {
	r, f := runRig(t)
	for kind, want := range map[string]string{
		"failed":      "the tool reported an error: boom",
		"refused":     "boom",
		"limit":       "boom",
		"unavailable": "Cerea could not do that right now (boom); try again later",
	} {
		f.mu.Lock()
		f.result = &mcp.CallToolResult{IsError: true, Meta: mcp.Meta{runKindMeta: kind}, Content: []mcp.Content{&mcp.TextContent{Text: "boom"}}}
		f.mu.Unlock()
		if _, err := callFind(r); err == nil || err.Error() != want {
			t.Errorf("%s: %v, want %q", kind, err, want)
		}
	}
	f.tokenEr = &link.OpError{Code: "forbidden", Message: "not paired"}
	r.mc.agentTools.runTokens = nil
	if _, err := callFind(r); err == nil || err.Error() != "not paired" {
		t.Errorf("token refusal: %v", err)
	}
}

func TestRunToolNameEscapesTheConnectorOnly(t *testing.T) {
	if got := runToolName("base:a/100%", "x/y"); got != "base:a%2F100%25/x/y" {
		t.Fatal(got)
	}
}

// An older Cerea offers no `tools` family: connector.call, as before.
func TestRunToolsNotUsedAgainstACereaWithoutThem(t *testing.T) {
	r, fc := connectorRig(t, permrules.Allow, nil)
	r.mc.xfer = &transfer.Client{Origin: "http://cerea.invalid"}
	if out, err := callFind(r); err != nil || out != "3 issues" {
		t.Fatalf("%q, %v", out, err)
	}
	if len(fc.calls("connector.call")) != 1 || len(fc.calls("tools.token")) != 0 {
		t.Fatalf("calls = %+v", fc.got)
	}
}
