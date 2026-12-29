package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"galopin/internal/filesconn"
	"galopin/internal/link"
	"galopin/internal/mcpconn"
)

// Local MCP connectors (PROTOCOL.md §10, ADR 0102): the machine serves the
// MCP servers of its own mcp.json to its owner's chat. The traffic itself is
// internal/mcpconn's; this file is the machine's side of it: the ops, the
// frames, the audit line.

// mcpConfigFileName is the connectors file beside credentials.json.
const mcpConfigFileName = "mcp.json"

// mcpConfigEnv names the environment variable that points galopin at another
// connectors file; --mcp-config wins over it.
const mcpConfigEnv = "GALOPIN_MCP_CONFIG"

// resolveMcpConfig picks the connectors file: --mcp-config, else
// $GALOPIN_MCP_CONFIG, else <stateDir>/mcp.json. A leading ~ is the home
// directory and a relative path is taken from the current directory at start.
// An explicit file must exist (the default may be absent). explicit says which.
func resolveMcpConfig(flagValue string, getenv func(string) string, stateDir string) (path string, explicit bool, err error) {
	src, raw := "--mcp-config", flagValue
	if raw == "" {
		src, raw = mcpConfigEnv, getenv(mcpConfigEnv)
	}
	if raw == "" {
		return filepath.Join(stateDir, mcpConfigFileName), false, nil
	}
	p := raw
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, "~"+string(filepath.Separator)) {
		home, herr := os.UserHomeDir()
		if herr != nil {
			return "", true, fmt.Errorf("%s %q: locating the home directory: %w", src, raw, herr)
		}
		p = filepath.Join(home, p[1:])
	}
	abs, aerr := filepath.Abs(p)
	if aerr != nil {
		return "", true, fmt.Errorf("%s %q: %w", src, raw, aerr)
	}
	st, serr := os.Stat(abs)
	if serr != nil {
		if os.IsNotExist(serr) {
			return "", true, fmt.Errorf("%s: no such file: %s", src, abs)
		}
		return "", true, fmt.Errorf("%s %s: %w", src, abs, serr)
	}
	if st.IsDir() {
		return "", true, fmt.Errorf("%s: %s is a directory, not a file", src, abs)
	}
	return abs, true, nil
}

// startConnectors builds the machine's connector hub from mcpPath
// and wires it to the link and the audit log. The hub reads mc.lnk when it
// sends, so it may be built before the link exists.
func (mc *machine) startConnectors(stateDir, mcpPath string) *mcpconn.Hub {
	hub := mcpconn.New(mcpconn.Config{
		Builtins: []*mcpconn.Builtin{mc.filesBuiltin(stateDir, ownPaths(stateDir, mc.credsPath, mcpPath))},
		Path:     mcpPath,
		StateDir: stateDir,
		Lookup:   os.LookupEnv,
		Logf:     logf,
		Trace:    os.Getenv("GALOPIN_MCP_TRACE") == "1",
		// A browser an older galopin ran is taken out of mcp.json before it is read, and is not
		// offered even where the file cannot be changed.
		BeforeLoad: func() { retireStandaloneBrowser(mcpPath, stateDir, logf) },
		Hide:       func(e *mcpconn.Entry) bool { return isStandaloneBrowser(e.Name, e.Args) },
		// The app's browser serves one task at a time, so it is one process. Cerea keeps one
		// channel per server open anyway.
		ServerLimits: map[string]int{playwrightConnectorName: 1},
		// ...and it outlives its channel: no idle stop, and a link that drops leaves it
		// running for the grace period.
		KeepAlive: map[string]bool{playwrightConnectorName: true},
		// ...and it is for Cerea's chat only, never an agent session's connector.
		LocalExclude: map[string]bool{playwrightConnectorName: true, legacyBrowserConnectorName: true, filesconn.Name: true},
		// Zero is the 10 minutes of PROTOCOL.md §10.6; tests shorten it.
		IdleTimeout: mc.mcpIdle,
		Audit:       func(server, tool, outcome string) { mc.audit.mcpCall(server, tool, outcome) },
		Send: func(channelID string, message []byte) error {
			if mc.lnk == nil {
				return errNoLink
			}
			return mc.lnk.PublishMcp(channelID, message)
		},
		Closed: func(channelID, reason string, detail *string) {
			if mc.lnk != nil {
				_ = mc.lnk.PublishMcpClosed(channelID, reason, detail)
			}
		},
	})
	mc.mcp = hub
	return hub
}

var errNoLink = errors.New("not connected to Cerea")

// HandleMcp implements link.McpHandler: one C→M mcp frame.
func (mc *machine) HandleMcp(channelID string, message json.RawMessage) {
	if mc.mcp != nil {
		mc.mcp.Message(channelID, message)
	}
}

// LinkDown implements link.McpHandler: the link dropped, so every channel
// closes (PROTOCOL.md §10.6).
func (mc *machine) LinkDown() {
	// Watches belong to the link: Cerea re-creates the ones it still wants.
	if mc.watcher != nil {
		mc.watcher.DropAll()
	}
	if mc.mcp != nil {
		mc.mcp.LinkDown()
	}
}

var _ link.McpHandler = (*machine)(nil)

// opMcp answers mcp.list, mcp.open, mcp.close, mcp.login and mcp.loginComplete (PROTOCOL.md §10.3).
func (mc *machine) opMcp(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	start := time.Now()
	res, oerr := mc.opMcpInner(ctx, op, args)
	if mc.mcp != nil {
		var a struct {
			Server    string `json:"server"`
			ChannelID string `json:"channelId"`
		}
		_ = json.Unmarshal(args, &a)
		outcome := "ok"
		if oerr != nil {
			outcome = oerr.Code + ": " + oerr.Message
		} else if m, ok := res.(map[string]any); ok && a.ChannelID == "" {
			if id, ok := m["channelId"].(string); ok {
				a.ChannelID = id
			}
		}
		mc.mcp.Tracef("link request %s: connector %q, channel %q, %s, %d ms", op, a.Server, a.ChannelID, outcome, time.Since(start).Milliseconds())
	}
	return res, oerr
}

func (mc *machine) opMcpInner(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	switch op {
	case "mcp.list":
		servers := []mcpconn.ServerView{}
		if mc.mcp != nil {
			servers = mc.mcp.List()
		}
		return map[string]any{"servers": servers}, nil
	case "mcp.open":
		var a struct {
			Server string `json:"server"`
		}
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
		if a.Server == "" {
			return nil, invalidArgs(errors.New("server is required"))
		}
		if mc.mcp == nil {
			return nil, opErrf("not_found", "no connector named %s", a.Server)
		}
		id, oerr := mc.mcp.Open(ctx, a.Server)
		if oerr != nil {
			return nil, &link.OpError{Code: oerr.Code, Message: oerr.Message}
		}
		return map[string]any{"channelId": id}, nil
	case "mcp.login":
		var a struct {
			Server      string `json:"server"`
			RedirectURI string `json:"redirectUri"`
		}
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
		if mc.mcp == nil {
			return nil, opErrf("not_found", "no connector named %s", a.Server)
		}
		u, oerr := mc.mcp.Login(ctx, a.Server, a.RedirectURI)
		if oerr != nil {
			return nil, &link.OpError{Code: oerr.Code, Message: oerr.Message}
		}
		return map[string]any{"authorizationUrl": u}, nil
	case "mcp.loginComplete":
		var a struct {
			Server string `json:"server"`
			Code   string `json:"code"`
			State  string `json:"state"`
		}
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
		if mc.mcp == nil {
			return nil, opErrf("not_found", "no connector named %s", a.Server)
		}
		if oerr := mc.mcp.LoginComplete(ctx, a.Server, a.Code, a.State); oerr != nil {
			return nil, &link.OpError{Code: oerr.Code, Message: oerr.Message}
		}
		return map[string]any{}, nil
	case "mcp.close":
		var a struct {
			ChannelID string `json:"channelId"`
		}
		if err := json.Unmarshal(args, &a); err != nil {
			return nil, invalidArgs(err)
		}
		if mc.mcp != nil && a.ChannelID != "" {
			mc.mcp.Close(a.ChannelID)
		}
		return map[string]any{}, nil
	}
	return nil, opErrf("unsupported", "unknown op %q", op)
}

// filesMaxMessage is the message cap of cerea-files: a document is handed over
// whole, up to filesconn.MaxDocumentBytes, which is a third larger as base64.
const filesMaxMessage = filesconn.MaxDocumentBytes*4/3 + 1<<20

// appDataDirs are the folders under home where the apps of goos keep their
// data. Linux has none of its own: those are dot folders, which are never shown.
func appDataDirs(home, goos string) []string {
	name := map[string]string{"darwin": "Library", "windows": "AppData"}[goos]
	if home == "" || name == "" {
		return nil
	}
	return []string{filepath.Join(home, name)}
}

// userHome is the user's home folder, "" when it cannot be told.
func userHome() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return home
}

// filesBuiltin is the built-in connector cerea-files (PROTOCOL.md §10.8, ADR 0138): the
// folders of files.json beside credentials.json, plus (on an agent pairing) the active
// workspaces, read-only. The list is read on every call, so a change needs no restart.
func (mc *machine) filesBuiltin(stateDir string, own []string) *mcpconn.Builtin {
	var warnMu sync.Mutex
	var warned string
	srv := filesconn.New(filesconn.Options{
		Source: func() []filesconn.Root {
			cfg, err := filesconn.Load(stateDir)
			if err != nil {
				warnMu.Lock()
				first := warned != err.Error()
				warned = err.Error()
				warnMu.Unlock()
				if first {
					logf("connectors: %v (no shared folders until it is fixed)", err)
				}
				cfg = filesconn.Config{}
			}
			var ws []string
			if mc.workspaces != nil {
				for _, w := range mc.workspaces.List(false) {
					ws = append(ws, w.Path)
				}
			}
			return filesconn.Roots(cfg, ws)
		},
		Deny:    mc.pol.EffectiveFileDeny(),
		Version: agentVersion,
		// The files a change replaced, for Cerea's Undo.
		UndoDir: filepath.Join(stateDir, "undo"),
		// Never part of a shared folder.
		Own: own,
		// Left out of a shared folder that holds it, such as the home folder.
		AppData: appDataDirs(userHome(), runtime.GOOS),
		// The Playwright engine's download folder, read only, for read_download (ADR 0144).
		Downloads: func() string {
			out := pathsFor(stateDir).pwOut
			if st, err := os.Stat(out); err != nil || !st.IsDir() {
				return ""
			}
			return out
		},
		Audit: func(op, path string, size int, outcome string) {
			if mc.audit != nil {
				mc.audit.filesConnector(op, path, size, outcome)
			}
		},
	})
	mc.sharedFiles = srv
	return &mcpconn.Builtin{
		Name:        filesconn.Name,
		Description: filesconn.Description,
		Present:     srv.Present,
		Signature:   srv.Signature,
		Serve:       srv.Serve,
		MaxMessage:  filesMaxMessage,
	}
}
