package mcpconn

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// Config wires a Hub to its machine.
type Config struct {
	// BeforeLoad runs before each read of the file (at New and on every change), so that the
	// caller can take out of it what it no longer serves.
	BeforeLoad func()
	// Hide leaves an entry of the file out of the hub: it is neither listed nor opened.
	Hide func(*Entry) bool
	// Path is mcp.json; a missing file is no servers.
	Path string
	// StateDir holds the OAuth sign-ins (<StateDir>/connectors).
	StateDir string
	// Lookup is galopin's own environment (default os.LookupEnv).
	Lookup func(string) (string, bool)
	Logf   func(format string, args ...any)
	// Audit records one tools/call: server, tool, outcome (ok, error,
	// refused). Never arguments or results (PROTOCOL.md §10.4).
	Audit func(server, tool, outcome string)
	// Send delivers a message to Cerea on a channel.
	Send func(channelID string, message []byte) error
	// Closed tells Cerea a channel ended (PROTOCOL.md §10.3).
	Closed func(channelID, reason string, detail *string)

	// BeforeStart runs before a stdio server of mcp.json is started for a channel
	// (galopin uses it to fetch the browser runtime's approval key). A non-nil
	// answer refuses the open with that error.
	BeforeStart func(ctx context.Context, e *Entry) *OpenError

	// BeforeCall runs before a tools/call to a stdio server is forwarded (galopin uses it to make
	// sure the browser runtime has its approval key before an action runs under one). A non-nil
	// answer is only logged; the call goes on, and the server refuses what it cannot do.
	BeforeCall func(ctx context.Context, e *Entry, tool string) *OpenError

	// KeepAlive names servers that outlive their channel: no idle stop, and when
	// the link goes down the process is kept for KeepAliveGrace and re-attached
	// to the next channel opened for it (the browser runtime: its Chrome window
	// may be in the user's hands). A galopin shutdown, mcp.close or a changed
	// mcp.json entry still stops it.
	KeepAlive      map[string]bool
	KeepAliveGrace time.Duration // default 15 min
	// KeepAliveIdle is how long a kept server's channel may be silent before the
	// channel is retired and the process parked (not stopped); default 1 hour.
	KeepAliveIdle time.Duration

	// Trace logs every connector frame by method and size (never params or results, which can
	// carry user data or secrets). galopin sets it from GALOPIN_MCP_TRACE=1 or --mcp-trace.
	Trace bool

	IdleTimeout time.Duration // default 10 min
	PollEvery   time.Duration // default 5 s
	MaxChannels int           // per server, default 4
	// ServerLimits lowers the channel limit of a named server (the browser runtime
	// owns one profile, so one process: its limit is 1).
	ServerLimits map[string]int
	// LocalExclude names servers the in-process (agent session) connector path
	// must never reach: LocalTools and LocalCall refuse them.
	LocalExclude map[string]bool
	// Builtins are the connectors galopin serves itself (builtin.go).
	Builtins []*Builtin
	// OpenCheck is how long an opened process is watched for an immediate
	// exit (default 150 ms).
	OpenCheck  time.Duration
	HTTPClient *http.Client
}

// ServerView is one McpServer of mcp.list (PROTOCOL.md §10.3).
type ServerView struct {
	Name         string    `json:"name"`
	Transport    Transport `json:"transport"`
	Description  *string   `json:"description"`
	State        string    `json:"state"`
	Detail       *string   `json:"detail"`
	AllowedTools []string  `json:"allowedTools"`
	OpenChannels int       `json:"openChannels"`
}

// OpenError is an mcp.open refusal, carrying the op error code.
type OpenError struct {
	Code    string
	Message string
}

func (e *OpenError) Error() string { return e.Message }

// Hub owns the machine's servers and their open channels.
type Hub struct {
	cfg    Config
	tokens *TokenStore
	client *http.Client

	mu          sync.Mutex
	entries     map[string]*Entry
	order       []string
	channels    map[string]*channel
	needsLogin  map[string]string // name -> fingerprint of the stored sign-in when it was flagged
	probed      map[string]bool   // name -> the server answered a probe without asking for a sign-in
	fileSig     string
	loadErr     string
	reloadCount int
	pending     map[string]*Pending    // state -> sign-in begun from the chat
	stopping    sync.WaitGroup         // transports closing, for Shutdown to wait on
	parked      map[string]*parkedConn // kept-alive servers without a channel, by name

	localMu       sync.Mutex
	localSessions map[string]*localSession // in-process clients (local.go), by server
	localOpening  map[string]*sync.Mutex   // held while one is opened
}

// New loads mcp.json and returns the hub.
func New(cfg Config) *Hub {
	if cfg.Lookup == nil {
		cfg.Lookup = os.LookupEnv
	}
	if cfg.Logf == nil {
		cfg.Logf = func(string, ...any) {}
	}
	if cfg.IdleTimeout == 0 {
		cfg.IdleTimeout = 10 * time.Minute
	}
	if cfg.KeepAliveGrace == 0 {
		cfg.KeepAliveGrace = 15 * time.Minute
	}
	if cfg.KeepAliveIdle == 0 {
		cfg.KeepAliveIdle = time.Hour
	}
	if cfg.PollEvery == 0 {
		cfg.PollEvery = 5 * time.Second
	}
	if cfg.MaxChannels == 0 {
		cfg.MaxChannels = 4
	}
	if cfg.OpenCheck == 0 {
		cfg.OpenCheck = 150 * time.Millisecond
	}
	if cfg.Send == nil {
		cfg.Send = func(string, []byte) error { return nil }
	}
	if cfg.Closed == nil {
		cfg.Closed = func(string, string, *string) {}
	}
	if cfg.Audit == nil {
		cfg.Audit = func(string, string, string) {}
	}
	client := cfg.HTTPClient
	if client == nil {
		client = newHTTPClient()
	}
	h := &Hub{cfg: cfg, client: client, entries: map[string]*Entry{}, channels: map[string]*channel{},
		needsLogin: map[string]string{}, probed: map[string]bool{}, pending: map[string]*Pending{}, parked: map[string]*parkedConn{}}
	h.tokens = NewTokenStore(cfg.StateDir, client)
	h.Reload()
	return h
}

// Tokens is the hub's sign-in store (for galopin connectors login).
func (h *Hub) Tokens() *TokenStore { return h.tokens }

// Configured reports whether mcp.json exists, which is what makes an agent
// machine say mcp in its hello.
func (h *Hub) Configured() bool {
	if _, err := os.Stat(h.cfg.Path); err == nil {
		return true
	}
	return h.builtinPresent()
}

func (h *Hub) builtinPresent() bool {
	for _, b := range h.cfg.Builtins {
		if b.Present != nil && b.Present() {
			return true
		}
	}
	return false
}

func (h *Hub) fileSignature() string {
	sig := "absent"
	if st, err := os.Stat(h.cfg.Path); err == nil {
		sig = fmt.Sprintf("%d:%d", st.ModTime().UnixNano(), st.Size())
	}
	for _, b := range h.cfg.Builtins {
		if b.Signature != nil {
			sig += "|" + b.Name + ":" + b.Signature()
		}
	}
	return sig
}

// withBuiltins adds the built-in connectors that have something to offer to the
// mcp.json entries. A built-in wins its name: the entry of mcp.json (already
// invalid, ReservedNames) is replaced, and the built-in says so in its detail.
func (h *Hub) withBuiltins(entries []*Entry) []*Entry {
	for _, b := range h.cfg.Builtins {
		if b.Present == nil || !b.Present() {
			continue
		}
		desc := b.Description
		e := &Entry{Name: b.Name, Transport: TransportBuiltin, Description: &desc, Builtin: b}
		replaced := false
		for i, old := range entries {
			if old.Name == b.Name {
				e.Note = "mcp.json also has an entry named " + b.Name + "; it is ignored"
				entries[i], replaced = e, true
			}
		}
		if !replaced {
			entries = append(entries, e)
		}
	}
	return entries
}

// Reload re-reads mcp.json. A file that does not parse leaves the servers as
// they were. Channels whose entry was removed or changed are closed with
// reason "config".
func (h *Hub) Reload() {
	if h.cfg.BeforeLoad != nil {
		h.cfg.BeforeLoad()
	}
	sig := h.fileSignature()
	entries, err := Load(h.cfg.Path, h.cfg.Lookup)
	if h.cfg.Hide != nil {
		entries = slices.DeleteFunc(entries, h.cfg.Hide)
	}
	h.mu.Lock()
	h.fileSig = sig
	if err != nil {
		if h.loadErr != err.Error() {
			h.cfg.Logf("connectors: %v (keeping the previous servers)", err)
		}
		h.loadErr = err.Error()
		// The servers of mcp.json stay as they were; the built-ins are not in that file.
		entries = nil
		for _, n := range h.order {
			if e := h.entries[n]; e != nil && e.Transport != TransportBuiltin {
				entries = append(entries, e)
			}
		}
	} else {
		h.loadErr = ""
	}
	h.mu.Unlock()
	entries = h.withBuiltins(entries)
	h.mu.Lock()
	next := map[string]*Entry{}
	order := make([]string, 0, len(entries))
	for _, e := range entries {
		next[e.Name] = e
		order = append(order, e.Name)
	}
	sort.Strings(order)
	var stale []*channel
	for name, old := range h.entries {
		if cur, ok := next[name]; !ok || !cur.Same(old) {
			delete(h.needsLogin, name)
			delete(h.probed, name)
		}
	}
	for _, ch := range h.channels {
		cur, ok := next[ch.entry.Name]
		if !ok || !cur.Same(ch.entry) || cur.State() != StateReady {
			stale = append(stale, ch)
		}
	}
	var staleParked []*parkedConn
	for name, p := range h.parked {
		if cur, ok := next[name]; !ok || !cur.Same(p.entry) || cur.State() != StateReady {
			staleParked = append(staleParked, p)
		}
	}
	h.entries, h.order = next, order
	h.reloadCount++
	h.mu.Unlock()
	for _, p := range staleParked {
		h.dropParked(p, "mcp.json changed")
	}
	for _, ch := range stale {
		detail := "mcp.json changed"
		ch.shutdown("config", &detail, true)
	}
	if len(entries) > 0 || h.fileSig != "absent" {
		h.cfg.Logf("connectors: %d server(s)", len(entries))
	}
}

// Watch re-reads mcp.json when it changes (a poll of its mtime and size: no
// file-watching dependency) until ctx ends.
func (h *Hub) Watch(ctx context.Context) {
	t := time.NewTicker(h.cfg.PollEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			h.mu.Lock()
			same := h.fileSig == h.fileSignature()
			h.mu.Unlock()
			if !same {
				h.Reload()
			}
		}
	}
}

func loginSentence(name string) string {
	return "Run `galopin connectors login " + name + "` on this machine."
}

// loginNeeded reports whether name is waiting for a sign-in; a sign-in stored
// since it was flagged clears it.
func (h *Hub) loginNeeded(e *Entry) bool {
	h.mu.Lock()
	was, flagged := h.needsLogin[e.Name]
	h.mu.Unlock()
	if !flagged {
		return false
	}
	// Compare what is stored now with what was stored when the flag was raised:
	// file mtimes come from a coarse kernel clock and cannot be ordered against
	// time.Now().
	if h.tokens.Fingerprint(e.Name) != was && h.tokens.Load(e.Name, e.URL) != nil {
		h.mu.Lock()
		delete(h.needsLogin, e.Name)
		delete(h.probed, e.Name)
		h.mu.Unlock()
		return false
	}
	return true
}

func (h *Hub) flagLogin(name string) {
	h.mu.Lock()
	h.needsLogin[name] = h.tokens.Fingerprint(name)
	h.mu.Unlock()
}

// List is mcp.list.
func (h *Hub) List() []ServerView {
	h.mu.Lock()
	entries := make([]*Entry, 0, len(h.order))
	counts := map[string]int{}
	for _, n := range h.order {
		entries = append(entries, h.entries[n])
	}
	for _, ch := range h.channels {
		counts[ch.entry.Name]++
	}
	h.mu.Unlock()
	out := make([]ServerView, 0, len(entries))
	for _, e := range entries {
		v := ServerView{Name: e.Name, Transport: e.Transport, Description: e.Description,
			State: e.State(), AllowedTools: e.AllowedTools, OpenChannels: counts[e.Name]}
		if e.Transport == TransportBuiltin {
			v.Transport = TransportStdio // the McpServer wire enum has no "builtin": it behaves as a local server
		}
		if e.Invalid != "" {
			d := e.Invalid
			v.Detail = &d
		} else if v.State == StateReady && e.Transport != TransportStdio && h.loginNeeded(e) {
			v.State = StateNeedsLogin
			d := loginSentence(e.Name)
			v.Detail = &d
		}
		if v.Detail == nil && e.Note != "" {
			d := e.Note
			v.Detail = &d
		}
		out = append(out, v)
	}
	return out
}

// Entry returns the named entry.
func (h *Hub) Entry(name string) *Entry {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.entries[name]
}

func newChannelID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "ch_" + hex.EncodeToString(b)
}

// Open is mcp.open: a new channel to the named server.
func (h *Hub) Open(ctx context.Context, name string) (string, *OpenError) {
	ch, oerr := h.open(ctx, name, nil)
	if oerr != nil {
		h.logOpenFailed(name, oerr)
		return "", oerr
	}
	return ch.id, nil
}

// Tracef logs one trace line when the trace switch is on.
func (h *Hub) Tracef(format string, args ...any) {
	if h.cfg.Trace {
		h.cfg.Logf("connectors trace: "+format, args...)
	}
}

// logOpenFailed says why an open was refused. The refusal travels to Cerea as an answer to
// mcp.open and, until this line, left nothing here: a connector that would not start was
// invisible on the machine (an empty log is a finding, AGENTS.md).
func (h *Hub) logOpenFailed(name string, oerr *OpenError) {
	h.cfg.Logf("connectors: %s: could not open a channel (%s): %s", name, oerr.Code, oerr.Message)
}

// open is Open's work; setup, when given, runs on the new channel before it
// starts (the in-process client points the channel's output at itself).
// limit is how many channels the named server may have open at once.
func (h *Hub) limit(name string) int {
	if n, ok := h.cfg.ServerLimits[name]; ok && n > 0 && n < h.cfg.MaxChannels {
		return n
	}
	return h.cfg.MaxChannels
}

func (h *Hub) open(ctx context.Context, name string, setup func(*channel)) (*channel, *OpenError) {
	h.mu.Lock()
	e := h.entries[name]
	open := 0
	for _, ch := range h.channels {
		if ch.entry.Name == name {
			open++
		}
	}
	var retire []*channel
	if e != nil && h.keeps(name) && open >= h.limit(name) {
		// A kept server has one process and the old channel's client is gone or
		// stale: retire the old channel (the process is parked) and adopt it.
		for _, ch := range h.channels {
			if ch.entry.Name == name {
				retire = append(retire, ch)
			}
		}
	}
	h.mu.Unlock()
	switch {
	case e == nil:
		return nil, &OpenError{"not_found", "no connector named " + name}
	case e.Invalid != "":
		return nil, &OpenError{"forbidden", "the connector " + name + " is invalid: " + e.Invalid}
	case e.Disabled:
		return nil, &OpenError{"forbidden", "the connector " + name + " is disabled on this machine"}
	case e.Transport != TransportStdio && h.loginNeeded(e):
		return nil, &OpenError{"forbidden", "the connector " + name + " needs a sign-in. " + loginSentence(name)}
	case open >= h.limit(name) && len(retire) == 0:
		return nil, &OpenError{"unavailable", fmt.Sprintf("the connector %s already has %d open channels", name, open)}
	}
	if e.Transport == TransportHTTP {
		if err := h.probe(ctx, e); err != nil {
			return nil, err
		}
	}
	if h.cfg.BeforeStart != nil && e.Transport == TransportStdio {
		if oerr := h.cfg.BeforeStart(ctx, e); oerr != nil {
			// Only a refusal (no key on this machine) ends the kept process; a transient
			// failure to fetch the key leaves it for the next try.
			if oerr.Code == "forbidden" {
				h.dropParkedNamed(name, "the key could not be refreshed")
			}
			return nil, oerr
		}
	}
	// Retire the old channel only now that nothing can refuse the open any more.
	for _, ch := range retire {
		ch.end("replaced", "closed", nil, true)
	}
	ch := newChannel(h, e)
	if p := h.takeParked(name, e); p != nil {
		ch.adopt = p
	}
	if setup != nil {
		setup(ch)
	}
	if oerr := ch.start(ctx); oerr != nil {
		return nil, oerr
	}
	return ch, nil
}

// probe asks an http server once whether it wants a sign-in: a bare ping,
// answered or not, whose only use is a 401 with WWW-Authenticate or a
// connection error, both of which are better said at open than at the first
// request. Done once per entry until the file changes.
func (h *Hub) probe(ctx context.Context, e *Entry) *OpenError {
	h.mu.Lock()
	done := h.probed[e.Name]
	h.mu.Unlock()
	if done {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.URL,
		bytes.NewReader([]byte(`{"jsonrpc":"2.0","id":"galopin-probe","method":"ping"}`)))
	if err != nil {
		return &OpenError{"unavailable", "cannot build the request: " + urlErr(err).Error()}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	hasAuth := false
	for k, v := range e.Headers {
		req.Header.Set(k, v)
		if strings.EqualFold(k, "Authorization") {
			hasAuth = true
		}
	}
	if !hasAuth {
		if hv, err := h.tokens.Header(ctx, e.Name, e.URL); err == nil && hv != "" {
			req.Header.Set("Authorization", hv)
		}
	}
	resp, err := h.client.Do(req)
	if err != nil {
		return &OpenError{"unavailable", "cannot reach the server: " + urlErr(err).Error()}
	}
	resp.Body.Close()
	if oauthChallenge(resp, e) {
		h.flagLogin(e.Name)
		return &OpenError{"forbidden", "the connector " + e.Name + " needs a sign-in. " + loginSentence(e.Name)}
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return &OpenError{"unavailable", "the server answered 401 Unauthorized: check the Authorization header of " + e.Name + " in mcp.json"}
	}
	if resp.StatusCode >= 500 {
		return &OpenError{"unavailable", "the server answered " + resp.Status}
	}
	h.mu.Lock()
	h.probed[e.Name] = true
	h.mu.Unlock()
	return nil
}

// Close is mcp.close: an unknown or closed channel is fine.
func (h *Hub) Close(channelID string) {
	h.mu.Lock()
	ch := h.channels[channelID]
	h.mu.Unlock()
	if ch != nil {
		ch.shutdown("closed", nil, false)
	}
}

// Message is one mcp frame from Cerea.
func (h *Hub) Message(channelID string, raw []byte) {
	h.mu.Lock()
	ch := h.channels[channelID]
	h.mu.Unlock()
	if ch == nil {
		// Cerea may be holding a channel galopin has closed: say so.
		h.cfg.Logf("connectors: a message for channel %s, which is not open here; telling Cerea it is closed", channelID)
		h.cfg.Closed(channelID, "closed", nil)
		return
	}
	ch.fromClient(raw)
}

// LinkDown closes every channel (PROTOCOL.md §10.6): nobody is left to hear
// a closed frame.
func (h *Hub) LinkDown() { h.closeAll(linkDownWhy) }

// Shutdown closes every channel and waits for the servers to stop.
func (h *Hub) Shutdown() { h.closeAll(shutdownWhy) }

const (
	shutdownWhy = "galopin stopping"
	linkDownWhy = "link down"
)

// parkedConn is a kept-alive server process waiting for the next channel. timer
// is read and written under Hub.mu.
type parkedConn struct {
	entry *Entry
	sc    *stdioConn
	timer *time.Timer
}

// keeps reports whether the named server outlives its channel.
func (h *Hub) keeps(name string) bool { return h.cfg.KeepAlive[name] }

// parkable: the reasons a kept server's channel ends without its process.
func parkable(why string) bool {
	return why == linkDownWhy || why == "idle" || why == "replaced"
}

func (h *Hub) stopTimer(p *parkedConn) {
	h.mu.Lock()
	t := p.timer
	h.mu.Unlock()
	if t != nil {
		t.Stop()
	}
}

// park keeps ch's process running with no channel: its output is dropped until
// a new channel adopts it, and it is stopped when the grace period ends. The
// process enters h.parked in the same critical section that removes the channel,
// so an open never finds neither.
func (h *Hub) park(ch *channel, sc *stdioConn, why string) {
	p := &parkedConn{entry: ch.entry, sc: sc}
	name := ch.entry.Name
	sc.rebind(&sink{
		message: func(raw []byte) {
			h.cfg.Logf("connectors: %s: dropping a message from the kept process (no channel)", name)
		},
		closed: func(reason, detail string) {
			h.mu.Lock()
			if h.parked[name] == p {
				delete(h.parked, name)
			}
			h.mu.Unlock()
			h.stopTimer(p)
			h.cfg.Logf("connectors: %s: kept process ended (%s)", name, reason)
		},
		authRequired: func() {},
		logf:         h.cfg.Logf,
	})
	h.mu.Lock()
	old := h.parked[name]
	h.parked[name] = p
	delete(h.channels, ch.id)
	p.timer = time.AfterFunc(h.cfg.KeepAliveGrace, func() { h.dropParked(p, "no link for "+h.cfg.KeepAliveGrace.String()) })
	h.mu.Unlock()
	if old != nil {
		h.stopTimer(old)
		h.closeParked(old, "replaced")
	}
	h.cfg.Logf("connectors: %s: kept running (channel %s, %s), stopping in %s unless reattached", name, ch.id, why, h.cfg.KeepAliveGrace)
}

// takeParked removes and returns the kept process of name, if it still runs and
// is still the process e describes; otherwise that process is stopped.
func (h *Hub) takeParked(name string, e *Entry) *parkedConn {
	h.mu.Lock()
	p := h.parked[name]
	delete(h.parked, name)
	h.mu.Unlock()
	if p == nil {
		return nil
	}
	h.stopTimer(p)
	select {
	case <-p.sc.Done():
		return nil
	default:
	}
	if !p.entry.Same(e) || e.State() != StateReady {
		h.closeParked(p, "mcp.json changed")
		return nil
	}
	return p
}

// dropParked stops a kept process that is still parked; one already taken,
// replaced or stopped by someone else is left alone.
func (h *Hub) dropParked(p *parkedConn, why string) {
	h.mu.Lock()
	if h.parked[p.entry.Name] != p {
		h.mu.Unlock()
		return
	}
	delete(h.parked, p.entry.Name)
	h.mu.Unlock()
	h.stopTimer(p)
	h.closeParked(p, why)
}

// closeParked stops a process that is no longer in h.parked.
func (h *Hub) closeParked(p *parkedConn, why string) {
	h.stopping.Add(1)
	go func() { <-p.sc.Done(); h.stopping.Done() }()
	p.sc.Close()
	h.cfg.Logf("connectors: %s: kept process stopped (%s)", p.entry.Name, why)
}

// dropParkedNamed stops the kept process of name, if any.
func (h *Hub) dropParkedNamed(name, why string) {
	h.mu.Lock()
	p := h.parked[name]
	h.mu.Unlock()
	if p != nil {
		h.dropParked(p, why)
	}
}

func (h *Hub) closeAll(why string) {
	h.mu.Lock()
	all := make([]*channel, 0, len(h.channels))
	for _, ch := range h.channels {
		all = append(all, ch)
	}
	h.mu.Unlock()
	for _, ch := range all {
		ch.end(why, "closed", nil, false)
	}
	if why == shutdownWhy {
		h.mu.Lock()
		kept := make([]*parkedConn, 0, len(h.parked))
		for _, p := range h.parked {
			kept = append(kept, p)
		}
		h.mu.Unlock()
		for _, p := range kept {
			h.dropParked(p, shutdownWhy)
		}
	}
	done := make(chan struct{})
	go func() { h.stopping.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(6 * time.Second):
	}
}

// OpenChannels is the number of channels open now.
func (h *Hub) OpenChannels() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.channels)
}

// loginTTL is how long a sign-in begun from the chat waits for its code.
const loginTTL = 10 * time.Minute

// Login is mcp.login (PROTOCOL.md §10.5): begin the OAuth sign-in with
// Cerea's redirectUri and answer the authorization URL. The verifier and
// state stay in memory for ten minutes.
func (h *Hub) Login(ctx context.Context, name, redirectURI string) (string, *OpenError) {
	e := h.Entry(name)
	switch {
	case e == nil:
		return "", &OpenError{"not_found", "no connector named " + name}
	case e.Invalid != "" || e.Disabled:
		return "", &OpenError{"forbidden", "the connector " + name + " is " + e.State() + " on this machine"}
	case e.Transport == TransportStdio:
		return "", &OpenError{"invalid", "the connector " + name + " is a stdio server: it needs no sign-in"}
	case redirectURI == "":
		return "", &OpenError{"invalid", "redirectUri is required"}
	}
	p, err := Begin(ctx, h.client, e, redirectURI)
	if err != nil {
		if strings.Contains(err.Error(), "did not ask for a sign-in") {
			return "", &OpenError{"invalid", "the connector " + name + " needs no sign-in: " + err.Error()}
		}
		return "", &OpenError{"unavailable", err.Error()}
	}
	h.mu.Lock()
	for st, old := range h.pending {
		if time.Since(old.Created) > loginTTL {
			delete(h.pending, st)
		}
	}
	h.pending[p.State] = p
	h.mu.Unlock()
	return p.AuthURL, nil
}

// LoginComplete is mcp.loginComplete: exchange the code, store the tokens.
func (h *Hub) LoginComplete(ctx context.Context, name, code, state string) *OpenError {
	h.mu.Lock()
	p := h.pending[state]
	delete(h.pending, state) // one use
	h.mu.Unlock()
	if p == nil || p.entry.Name != name || time.Since(p.Created) > loginTTL {
		return &OpenError{"invalid", "the sign-in is unknown or expired: start it again"}
	}
	if code == "" {
		return &OpenError{"invalid", "code is required"}
	}
	if err := p.Complete(ctx, h.tokens, code); err != nil {
		return &OpenError{"backend", err.Error()}
	}
	h.mu.Lock()
	delete(h.needsLogin, name)
	delete(h.probed, name)
	h.mu.Unlock()
	return nil
}
