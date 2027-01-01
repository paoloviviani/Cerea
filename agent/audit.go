package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// auditLoggerMaxBytes rotates audit.log once it passes this size, keeping
// exactly one previous generation (audit.log.1) — enough to survive a
// terminal session or two of refusals without growing without bound.
const auditLoggerMaxBytes = 5 << 20

// auditLogger is galopin's local record of terminal opens/closes and policy
// refusals (PROTOCOL.md §9.3, ADR 0090 §7): the one Cerea cannot rewrite,
// because it never leaves this machine. It NEVER records keystrokes,
// terminal output, or file content — every method here takes only
// identifiers and metadata, never a byte of what passed through a session.
type auditLogger struct {
	mu   sync.Mutex
	path string
	file *os.File
}

// newAuditLogger opens (creating if needed) <stateDir>/audit.log at 0600,
// appending.
func newAuditLogger(stateDir string) (*auditLogger, error) {
	path := filepath.Join(stateDir, "audit.log")
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, fmt.Errorf("opening audit log: %w", err)
	}
	return &auditLogger{path: path, file: f}, nil
}

// Close closes the underlying file.
func (a *auditLogger) Close() error {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.file.Close()
}

// write appends one JSON-line entry, rotating first if the file has grown
// past auditLoggerMaxBytes. Nil-receiver-safe: every public method on
// *auditLogger is, so callers never need a nil check of their own (run.go
// wires a real one; tests that don't care simply never call AttachAudit,
// leaving machine.audit nil).
func (a *auditLogger) write(entry map[string]any) {
	if a == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if info, err := a.file.Stat(); err == nil && info.Size() > auditLoggerMaxBytes {
		a.rotateLocked()
	}
	entry["at"] = time.Now().UTC().Format(time.RFC3339Nano)
	body, err := json.Marshal(entry)
	if err != nil {
		return
	}
	body = append(body, '\n')
	_, _ = a.file.Write(body)
}

func (a *auditLogger) rotateLocked() {
	_ = a.file.Close()
	_ = os.Rename(a.path, a.path+".1")
	f, err := os.OpenFile(a.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	a.file = f
}

// terminalOpen records that a terminal was opened: id, cwd, shell, and the
// timestamp write adds — never a byte of what the shell prints or receives.
func (a *auditLogger) terminalOpen(id, cwd, shell string) {
	a.write(map[string]any{"action": "terminal.open", "id": id, "cwd": cwd, "shell": shell})
}

// terminalClose records that a terminal closed (exited, was closed, or was
// torn down by a revoke).
func (a *auditLogger) terminalClose(id string) {
	a.write(map[string]any{"action": "terminal.close", "id": id})
}

// fileWrite records one files.write: the workspace, the path, the size of
// what was sent and how it ended ("ok", or the error code). Never a byte of
// the content.
func (a *auditLogger) fileWrite(workspace, path string, size int, outcome string) {
	a.write(map[string]any{"action": "files.write", "workspace": workspace, "path": path, "bytes": size, "outcome": outcome})
}

// filesConnector records one change made through the built-in cerea-files connector
// (PROTOCOL.md §10.8): the tool, the absolute path, the bytes written and how it ended.
// Never a byte of content. Reads are audited as mcp.call lines, like every connector tool.
func (a *auditLogger) filesConnector(tool, path string, size int, outcome string) {
	a.write(map[string]any{"action": "cerea-files." + tool, "path": path, "bytes": size, "outcome": outcome})
}

// fileTransfer records one files.push or files.pull (ADR 0152): the op, workspace, path, size and how
// it ended. Never a byte of the content, and never the ticket.
func (a *auditLogger) fileTransfer(workspace, op, path string, size int, outcome string) {
	a.write(map[string]any{"action": op, "workspace": workspace, "path": path, "bytes": size, "outcome": outcome})
}

// fileDelete records one files.delete: the path and how it ended.
func (a *auditLogger) fileDelete(workspace, path, outcome string) {
	a.write(map[string]any{"action": "files.delete", "workspace": workspace, "path": path, "outcome": outcome})
}

// gitOp records one git panel write: the workspace, the op and how it ended.
// Never a path, a commit message or a diff.
func (a *auditLogger) gitOp(workspace, op, outcome string) {
	a.write(map[string]any{"action": op, "workspace": workspace, "outcome": outcome})
}

// fileUpload records one files.upload: the workspace, the folder and name,
// the size and how it ended. Never a byte of the content.
func (a *auditLogger) fileUpload(workspace, dir, name string, size int, outcome string) {
	a.write(map[string]any{"action": "files.upload", "workspace": workspace, "dir": dir, "name": name, "bytes": size, "outcome": outcome})
}

// browserStage records one file staged for the browser: its name, size and how it ended
// (when it was whole, or why it was refused). Never a byte of the content.
func (a *auditLogger) browserStage(name string, size int64, outcome string) {
	a.write(map[string]any{"action": "browser.stage", "name": name, "bytes": size, "outcome": outcome})
}

// refusal records a policy veto: which op was refused and why, never the
// arguments that op carried.
func (a *auditLogger) refusal(op, reason string) {
	a.write(map[string]any{"action": "refusal", "op": op, "reason": reason})
}

// command records one session.command decision (PROTOCOL.md §6): the
// command's name, its derived origin, whether its template expands shell,
// and the decision ("run" or "refused") — never the arguments and never
// the expanded text, which are the parts that could carry a secret.
func (a *auditLogger) command(name, origin, shell, decision string) {
	a.write(map[string]any{
		"action": "command", "name": name, "origin": origin, "shell": shell, "decision": decision,
	})
}

// projectConfigOverride records that a workspace's own opencode.json sets
// routing keys (provider, enabled_providers, model, small_model, agent
// models) on a machine that loads project config: the pin routes to the
// gateway regardless, and this row is how the person sees the attempt.
func (a *auditLogger) projectConfigOverride(workspace, session string, keys []string) {
	a.write(map[string]any{"action": "project_config.override_attempt", "workspace": workspace, "session": session, "keys": keys})
}

// globalConfigModelPin records an opencode global config source pinning a
// model outside Pystino (modelpins.go): the file and the key, never edited,
// only reported — background results and scheduled runs fail or bypass the
// gateway while it stands.
func (a *auditLogger) globalConfigModelPin(file, key, model string) {
	a.write(map[string]any{"action": "global_config.model_pin", "file": file, "key": key, "model": model})
}

// agentTool records one agent-coordination tool call (PROTOCOL.md §6 "Agent
// tools"): the tool, the calling session, the target (the spawned child, or
// the addressed session), the decision and the reason for a refusal — never
// the prompt or message text.
func (a *auditLogger) agentTool(tool, from, to, decision, reason string) {
	entry := map[string]any{"action": "agent_tool", "tool": tool, "from": from, "decision": decision}
	if to != "" {
		entry["to"] = to
	}
	if reason != "" {
		entry["reason"] = reason
	}
	a.write(entry)
}

// coordRecv records one relayed-coordination request this machine answered
// (ADR 0121): the op, Cerea's relayId (it joins the two machines' lines and
// Cerea's audit rows), the sending computer's id, the session it reached and the
// outcome. Never a text, a prompt, a title or what was read. Nil-safe.
func (a *auditLogger) coordRecv(op, relayID, fromComputer, session, outcome string) {
	entry := map[string]any{"action": "coord.recv", "op": op, "outcome": outcome}
	if relayID != "" {
		entry["relayId"] = relayID
	}
	if fromComputer != "" {
		entry["fromComputer"] = fromComputer
	}
	if session != "" {
		entry["session"] = session
	}
	a.write(entry)
}

// agentToolSchedule is agentTool for a schedule tool: the subject is a
// schedule (its id, or the name of one being created), never its prompt.
func (a *auditLogger) agentToolSchedule(tool, from, schedule, decision, reason string) {
	entry := map[string]any{"action": "agent_tool", "tool": tool, "from": from, "decision": decision}
	if schedule != "" {
		entry["schedule"] = schedule
	}
	if reason != "" {
		entry["reason"] = reason
	}
	a.write(entry)
}

// permission records one answer to a permission ask (PROTOCOL.md §6
// "Permissions"): the session, the request, the tool class, the decision that
// took effect and who gave it — "user" for a person's permission.reply. The
// decision is "always" when the reply stored an exception (the answer opencode
// got was "once"). Never a pattern: for bash the pattern IS the
// command text. capped marks a reply the ceiling lowered from "always".
// reason carries the refusal text of a galopin rejection (a Deny-root ask
// refused before any card); empty for a person's own reply.
func (a *auditLogger) permission(session, requestID, tool, decision, by string, capped bool, reason string) {
	entry := map[string]any{"action": "permission", "session": session, "requestId": requestID, "tool": tool, "decision": decision, "by": by}
	if capped {
		entry["capped"] = true
	}
	if reason != "" {
		entry["reason"] = reason
	}
	a.write(entry)
}

// permissionReply records a person's or a review model's answer to a card
// (PROTOCOL.md §6 permission.reply): the same row as permission(), plus the
// actor's model and reason when the answer is by:"auto", and whether it was
// applied (an answer to an ask already resolved never happened).
func (a *auditLogger) permissionReply(session, requestID, tool, decision string, actor replyActor, capped, applied bool, note ...string) {
	entry := map[string]any{"action": "permission", "session": session, "requestId": requestID, "tool": tool,
		"decision": decision, "by": actor.by(), "applied": applied}
	if actor.Kind == actorReviewModel {
		entry["model"] = actor.ModelID
		entry["reason"] = actor.Reason
	}
	if actor.Kind == actorRule {
		entry["reason"] = actor.Reason
	}
	if capped {
		entry["capped"] = true
	}
	if len(note) > 0 && note[0] != "" {
		entry["note"] = note[0]
	}
	a.write(entry)
}

// permissionSavedDropped records an over-broad saved approval (a bare `*`
// given on a card limited to ask) dropped when the agent started.
func (a *auditLogger) permissionSavedDropped(session, permission string) {
	a.write(map[string]any{"action": "permission.saved.dropped", "session": session, "tool": permission, "reason": "matched everything"})
}

// permissionSavedRemove records an exception being removed (no patterns).
func (a *auditLogger) permissionSavedRemove(session, id string) {
	a.write(map[string]any{"action": "permission.saved.remove", "session": session, "id": id})
}

// agentsSetDefault records the computer's default agent being changed from the
// panel.
func (a *auditLogger) agentsSetDefault(engine string) {
	a.write(map[string]any{"action": "agents.setDefault", "engine": engine})
}

// agentsSetSetup records whose settings an agent was put on.
func (a *auditLogger) agentsSetSetup(engine, setup string) {
	a.write(map[string]any{"action": "agents.setSetup", "engine": engine, "setup": setup})
}

// agentsTools records Cerea's tools being added to, or taken out of, an agent's
// own settings.
func (a *auditLogger) agentsTools(engine string, install bool) {
	a.write(map[string]any{"action": "agents.tools", "engine": engine, "install": install})
}

// profilesSet records the machine's delegate profiles being replaced from the
// panel: how many there are and which is the default ("" for none). Model ids
// are not secret but are not needed in the row.
func (a *auditLogger) profilesSet(count int, def string) {
	a.write(map[string]any{"action": "profiles.set", "count": count, "default": def})
}

// permissionMode records a session's Deny / Ask / Allow selector being set: the
// blanket decides what runs without a card, so it is a decision worth a row.
func (a *auditLogger) permissionMode(session, mode string) {
	a.write(map[string]any{"action": "permission.mode", "session": session, "mode": mode})
}

// coordinationGrant records a session.grantCoordination call: the session, the
// keys asked for (an empty list is a clear) and the outcome — ok, or why it did
// not take effect. The grant is a decision about what runs without a card.
func (a *auditLogger) coordinationGrant(session string, keys []string, outcome string) {
	if keys == nil {
		keys = []string{}
	}
	a.write(map[string]any{"action": "session.grantCoordination", "session": session, "keys": keys, "outcome": outcome})
}

// permissionTightened records a tightened permission policy being taken in
// while the agent ran, and that opencode was restarted to apply it.
func (a *auditLogger) permissionTightened(restarted bool) {
	a.write(map[string]any{"action": "permission.tightened", "restarted": restarted})
}

// mcpCall records one MCP tools/call (PROTOCOL.md §10.4): the connector, the
// tool and the outcome (ok, error, refused) — never the arguments or the result.
func (a *auditLogger) mcpCall(server, tool, outcome string) {
	a.write(map[string]any{"action": "mcp.call", "server": server, "tool": tool, "outcome": outcome})
}

// upgrade records an upgrade Cerea asked for (machine.upgrade): started, or why not.
func (a *auditLogger) upgrade(outcome string) {
	a.write(map[string]any{"action": "upgrade", "outcome": outcome})
}
