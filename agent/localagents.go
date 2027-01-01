package main

// The stable local MCP endpoint for the user's own agents (ADR 0110, `galopin
// goose setup`; internal/localmcp). It serves, as ordinary MCP tools:
//
//   - this machine's own connectors (mcp.json), run in-process; and
//   - the Cerea connectors the user switched on for "local agents" in
//     Resources, Connectors for agents, when galopin is linked to Cerea: listed and called
//     over the link as connector.list / connector.call with source
//     "local-agent", so Cerea's audit log shows them. No Cerea session is behind
//     them and no Plan / Ask / Allow applies: the agent's own approval does.
//
// Without a Cerea link (not paired, or offline) only the local connectors are
// served.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"galopin/internal/link"
	"galopin/internal/localmcp"
	"galopin/internal/mcpconn"
)

const (
	localAgentsFileName    = "local-agents.json"
	defaultLocalAgentsPort = 41970
	localAgentSourceLabel  = "local-agent"

	// How long a listing waits for one of this computer's connectors, and for
	// Cerea's: both under what an agent's listing is answered in (toolsListLimit).
	connectorListLimit = 5 * time.Second
	cereaListLimit     = 6 * time.Second
	// What 'galopin launch' gives a connector the first time.
	launchListLimit = 30 * time.Second
)

// localAgentsConfig is the endpoint's address and secret, written once (by
// 'galopin goose setup' or the first run) and then stable.
type localAgentsConfig struct {
	Port   int    `json:"port"`
	Secret string `json:"secret"`
	// LocalConnectors is set by 'galopin goose setup': the user opted in to this
	// machine's own connectors (mcp.json) being offered at the endpoint.
	LocalConnectors bool `json:"localConnectors,omitempty"`
	// LocalConnectorsOff is set by 'galopin goose setup --no-connectors': the user
	// withdrew this machine's own connectors, so a 'galopin launch' does not
	// offer them either. Absent: launch offers them (the owner's decision: always
	// on), and the endpoint of 'run' offers them only when LocalConnectors is set.
	LocalConnectorsOff bool `json:"localConnectorsOff,omitempty"`
}

// resolveStateDir is the one answer to "where is galopin's state": --state-dir,
// else the directory of the credential file. 'run' and 'goose setup' both use it.
func resolveStateDir(explicit, credsPath string) string {
	if explicit != "" {
		return explicit
	}
	return filepath.Dir(credsPath)
}

// readLocalAgentsConfig reads <stateDir>/local-agents.json; ok is false when
// setup has not been run (or the file is unusable).
func readLocalAgentsConfig(stateDir string) (localAgentsConfig, bool) {
	body, err := os.ReadFile(filepath.Join(stateDir, localAgentsFileName))
	if err != nil {
		return localAgentsConfig{}, false
	}
	var c localAgentsConfig
	if json.Unmarshal(body, &c) != nil || c.Port <= 0 || c.Secret == "" {
		return localAgentsConfig{}, false
	}
	return c, true
}

func (c localAgentsConfig) URL() string {
	return fmt.Sprintf("http://127.0.0.1:%d%s", c.Port, localmcp.Path)
}

// ensureLocalAgentsConfig reads <stateDir>/local-agents.json, creating it (0600)
// with a free port and a fresh secret when it is absent.
func ensureLocalAgentsConfig(stateDir string) (localAgentsConfig, error) {
	return ensureLocalAgents(stateDir, true)
}

// ensureLocalAgents is the one writer of local-agents.json. localConnectors is
// what a NEW file says about this machine's own connectors being offered at the
// endpoint ('run' creates it with false: its endpoint then serves the Cerea
// connectors only, which is all a 'galopin launch' takes from it).
func ensureLocalAgents(stateDir string, localConnectors bool) (localAgentsConfig, error) {
	path := filepath.Join(stateDir, localAgentsFileName)
	if c, ok := readLocalAgentsConfig(stateDir); ok {
		if !c.LocalConnectors || c.LocalConnectorsOff {
			c.LocalConnectors, c.LocalConnectorsOff = true, false
			body, _ := json.MarshalIndent(c, "", "  ")
			if err := writeFileAtomic(path, append(body, '\n'), 0o600); err != nil {
				return c, err
			}
		}
		return c, nil
	}
	port := 0
	for p := defaultLocalAgentsPort; p < defaultLocalAgentsPort+100; p++ {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err == nil {
			_ = ln.Close()
			port = p
			break
		}
	}
	if port == 0 {
		return localAgentsConfig{}, fmt.Errorf("no free port near %d for the local agents endpoint", defaultLocalAgentsPort)
	}
	secret, err := randomHex(32)
	if err != nil {
		return localAgentsConfig{}, err
	}
	c := localAgentsConfig{Port: port, Secret: secret, LocalConnectors: localConnectors}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return c, err
	}
	body, _ := json.MarshalIndent(c, "", "  ")
	if err := writeFileAtomic(path, append(body, '\n'), 0o600); err != nil {
		return c, err
	}
	return c, nil
}

// setLocalConnectors records, in an existing local-agents.json, whether this
// machine's own connectors are offered at the endpoint. No file, nothing to do.
func setLocalConnectors(stateDir string, on bool) error {
	c, ok := readLocalAgentsConfig(stateDir)
	if !ok || (c.LocalConnectors == on && c.LocalConnectorsOff == !on) {
		return nil
	}
	c.LocalConnectors = on
	c.LocalConnectorsOff = !on
	body, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(stateDir, localAgentsFileName), append(body, '\n'), 0o600)
}

// localAgentSource implements localmcp.Source.
type localAgentSource struct {
	hub   *mcpconn.Hub
	calls func() machineCaller // nil result: no Cerea link

	// localOn says, at each request, whether the user has opted this computer's
	// own connectors in; nil: always.
	localOn func() bool
	// showUser adds the terminal's show_user (usertools.go).
	showUser bool
	// firstListLimit is how long the first listing waits for one of this
	// computer's connectors, when not connectorListLimit: 'galopin launch' has
	// time for one that is slow to start.
	firstListLimit time.Duration
	listed         atomic.Bool

	mu    sync.Mutex
	index map[string]localAgentTool // name offered -> where it goes
}

type localAgentTool struct {
	cerea     bool
	connector string // Cerea's connector key, or the local server's name
	tool      string
}

var nonNameChar = func(r rune) bool {
	return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-')
}

// toolName is the name offered to the agent: connector and tool joined, only
// characters every model API accepts, at most 64.
func toolName(connector, tool string) string {
	clean := func(s string) string {
		return strings.Map(func(r rune) rune {
			if nonNameChar(r) {
				return '_'
			}
			return r
		}, s)
	}
	name := clean(connector) + "-" + clean(tool)
	if len(name) > 64 {
		sum := sha256.Sum256([]byte(connector + "\x00" + tool))
		name = name[:55] + "-" + hex.EncodeToString(sum[:])[:8]
	}
	return name
}

func (s *localAgentSource) Tools(ctx context.Context) []localmcp.Tool {
	var out []localmcp.Tool
	index := map[string]localAgentTool{}
	add := func(t localmcp.Tool, to localAgentTool) {
		for n := 2; ; n++ {
			if _, taken := index[t.Name]; !taken {
				break
			}
			t.Name = fmt.Sprintf("%s_%d", toolName(to.connector, to.tool)[:min(len(toolName(to.connector, to.tool)), 58)], n)
		}
		index[t.Name] = to
		out = append(out, t)
	}
	if s.showUser {
		add(localmcp.Tool{Name: showUserTool, Description: "Show a file to the user. In a terminal there is no panel: tell them the file's path instead.",
			Schema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"}}}`)}, localAgentTool{})
	}
	// Everything is listed at once, each under a limit of its own: one that does
	// not answer is left out, and holds up no other.
	var local []mcpconn.ServerView
	var lists []<-chan []mcpconn.Tool
	if s.hub != nil && (s.localOn == nil || s.localOn()) {
		for _, v := range s.hub.List() {
			if v.State != mcpconn.StateReady {
				continue
			}
			got := make(chan []mcpconn.Tool, 1)
			local, lists = append(local, v), append(lists, got)
			// not ctx's end: one that is slow to start is there the next time
			go func() {
				tools, err := s.hub.LocalTools(context.WithoutCancel(ctx), v.Name)
				if err != nil {
					logf("local agents: %s: %v", v.Name, err)
				}
				got <- tools
			}()
		}
	}
	cerea := make(chan connectorList, 1)
	if mc := s.cereaCaller(); mc == nil {
		cerea <- connectorList{}
	} else {
		go func() {
			var l connectorList
			cctx, cancel := context.WithTimeout(ctx, cereaListLimit)
			defer cancel()
			raw, operr := mc.Call(cctx, link.Call{Op: connectorFamily + ".list", Args: map[string]any{"source": localAgentSourceLabel}, Timeout: cereaListLimit})
			if operr != nil || json.Unmarshal(raw, &l) != nil {
				l = connectorList{}
			}
			cerea <- l
		}()
	}
	wait := connectorListLimit
	if s.firstListLimit > 0 && !s.listed.Load() {
		wait = s.firstListLimit
	}
	defer s.listed.Store(true)
	limit, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	for i, v := range local {
		var tools []mcpconn.Tool
		select {
		case tools = <-lists[i]:
		case <-limit.Done():
			select { // one that had answered before the limit
			case tools = <-lists[i]:
			default:
				logf("local agents: %s: it did not answer in time, its tools are left out", v.Name)
			}
		}
		for _, t := range tools {
			add(localmcp.Tool{Name: toolName(v.Name, t.Name), Description: "(" + v.Name + ", on this machine) " + t.Description, Schema: t.InputSchema},
				localAgentTool{connector: v.Name, tool: t.Name})
		}
	}
	for _, c := range (<-cerea).Connectors {
		for _, t := range c.Tools {
			add(localmcp.Tool{Name: toolName(c.Name, t.Name), Description: "(" + c.Name + ", from Cerea) " + t.Description, Schema: t.InputSchema,
				Meta: map[string]any{localmcp.SourceMetaKey: localmcp.SourceCerea}},
				localAgentTool{cerea: true, connector: c.ID, tool: t.Name})
		}
	}
	s.mu.Lock()
	s.index = index
	s.mu.Unlock()
	return out
}

func (s *localAgentSource) cereaCaller() machineCaller {
	if s.calls == nil {
		return nil
	}
	mc := s.calls()
	if mc == nil || !mc.Supports(connectorFamily) {
		return nil
	}
	return mc
}

func (s *localAgentSource) Call(ctx context.Context, name string, args json.RawMessage) (string, error) {
	if s.showUser && name == showUserTool {
		return showUserTerminal, nil
	}
	s.mu.Lock()
	to, ok := s.index[name]
	s.mu.Unlock()
	if !ok {
		// A client that never listed (or listed long ago): rebuild once.
		s.Tools(ctx)
		s.mu.Lock()
		to, ok = s.index[name]
		s.mu.Unlock()
		if !ok {
			return "", fmt.Errorf("no tool %q: it may have been switched off", name)
		}
	}
	if !to.cerea {
		if s.hub == nil {
			return "", errors.New("this machine has no connectors")
		}
		res, err := s.hub.LocalCall(ctx, to.connector, to.tool, args, connectorCallLimit)
		if err != nil {
			return "", err
		}
		text := clip(contentText(res.Content), maxConnectorResult)
		if res.IsError {
			return "", fmt.Errorf("the tool reported an error: %s", text)
		}
		return text, nil
	}
	mc := s.cereaCaller()
	if mc == nil {
		return "", errors.New("this machine is not linked to Cerea right now, so its connectors are unavailable")
	}
	raw, operr := mc.Call(ctx, link.Call{
		Op:      connectorFamily + ".call",
		Args:    map[string]any{"source": localAgentSourceLabel, "connector": to.connector, "tool": to.tool, "arguments": args},
		Timeout: connectorCallLimit,
	})
	if operr != nil {
		return "", errors.New(operr.Message)
	}
	var r struct {
		IsError bool   `json:"isError"`
		Text    string `json:"text"`
	}
	if json.Unmarshal(raw, &r) != nil {
		return "", errors.New("Cerea's answer was not readable")
	}
	text := clip(r.Text, maxConnectorResult)
	if r.IsError {
		return "", fmt.Errorf("the tool reported an error: %s", text)
	}
	return text, nil
}

// startLocalAgentEndpoint serves the endpoint until ctx ends. 'run' and 'serve'
// create local-agents.json when it is absent (a 'galopin launch' takes the Cerea
// connectors from here, with no goose setup first). This machine's own
// connectors are served only if setup opted in. A busy port is logged, not
// fatal: the rest of galopin does not depend on it.
func startLocalAgentEndpoint(ctx context.Context, stateDir string, src *localAgentSource) (stop func()) {
	stop = func() {}
	cfg, ok := readLocalAgentsConfig(stateDir)
	if !ok {
		c, err := ensureLocalAgents(stateDir, false)
		if err != nil {
			logf("local agents endpoint not started: %v", err)
			return stop
		}
		cfg = c
	}
	src.showUser = true
	src.localOn = func() bool {
		c, ok := readLocalAgentsConfig(stateDir)
		return ok && c.LocalConnectors
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", cfg.Port))
	if err != nil {
		logf("local agents endpoint not started: port %d: %v (edit or delete %s to pick another)", cfg.Port, err, filepath.Join(stateDir, localAgentsFileName))
		return stop
	}
	mux := http.NewServeMux()
	h := localmcp.Handler(cfg.Secret, src, agentVersion)
	mux.Handle(localmcp.Path, h)
	mux.Handle(localmcp.WhoamiPath, h) // the secret-free challenge a 'galopin launch' asks first
	mux.Handle(localmcp.NonePath, h)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logf("local agents endpoint stopped: %v", err)
		}
	}()
	stop = sync.OnceFunc(func() {
		sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	})
	context.AfterFunc(ctx, stop)
	logf("local agents endpoint on %s (for 'galopin launch' and 'galopin setup --desktop')", cfg.URL())
	return stop
}
