# ADR 0129 (draft): an agent cleans up the sessions it started

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0129-agent-session-cleanup.md` by the
  owner, like `adr-0128-handback-readopts-owned-tabs.md`. Owner decisions of 2026-12-01. Extends
  ADR 0099 (delegates and report-back); touches ADR 0097 (Plan), ADR 0107 (the agents class) and ADR
  0121 (relayed coordination).

## Context

An agent hands work to other sessions with `session_spawn` and `session_committee` (ADR 0099). A
delegate reports back and is then finished, but it stays: a row in the user's session list, an
engine session on the machine and, if its turn never ended, a process still working. A long
delegation (a committee, a chain of two spawns, a scheduled run that starts helpers every night)
leaves a pile the user has to archive one by one, and an orphaned running turn costs tokens for
nobody. The agent that started them knows best when it no longer needs them, and had no way to
say so.

## Decision

A new agent tool, `session_cleanup {target, cascade?}`, stops and deletes a session the caller
started, and by default everything that session started in turn.

1. **Cleanup is stop, then delete, and it is irreversible.** For each session: a running turn is
   cancelled (the path `session.cancel` takes, so a Stop is not reported back as a result), then
   the session is deleted (the path `session.delete` takes). The transcript goes with it.
2. **Scope is the caller's own spawn tree.** The tree is read from the persisted spawn markers
   (`SpawnedBy`) and followed transitively from the caller: its delegates, their delegates, and
   committee members. Never the caller, never an ancestor (the session that started it, or
   started that), never a session another computer started (a marker with `ComputerID`), and
   nothing the caller's line of spawns did not create: a sibling's spawn, an unrelated session or
   another workspace's session is refused. The walk is cycle-safe.
3. **Order: leaves first, the target last.** `cascade` is `true` by default; `cascade:false` is
   refused when the target started anything, so nothing is left running with no spawner.
4. **No approval card inside the tree.** It is part of the same decision as ADR 0099's delegate
   rule (`decide.CoordinationFor` with the spawn tree as the delegate relation), not a side door.
   The machine owner's local Deny of the agents class refuses it, and so does the Plan word, as
   they refuse `session_spawn`. Outside the tree there is no card to approve it: the call is
   refused with a message. A scheduled or unattended run behaves the same; nothing in it waits for a
   person.
5. **The report is the answer.** It lists each session as stopped, deleted or failed, with the
   reason. A failure does not hide the rest: a session whose own session failed is left in place
   (deleting it would orphan the one below it) and says so, and the spawn markers still link what
   remains, so asking again finishes the job. A running session that could not be stopped is not
   deleted.
6. **Bookkeeping goes with the sessions.** The spawn markers of what was deleted are removed
   (`ToolHost.ForgetSpawnMarks`), and so are the delegate records, the reports still queued from
   or for them, and their committee seats: nothing is delivered to a spawner about a session that
   is gone, and no committee waits for a member that is gone.
7. **Every use is an audit row** (`allow`, reason "own spawn tree", then `done` with the counts),
   never a session's text.

### Why delete, not archive

The engines have no archive. opencode has delete and nothing else, and `session.archive` on the
wire is galopin's own name for the same `DeleteSession` call (`dispatch.go`: both ops share one
path). A tool called "archive" would promise a way back that does not exist. The tool says what
it does.

### Sessions on other computers (ADR 0121)

The relay can **not** carry a cancel or a delete with the same proof it carries a spawn, and
`session_cleanup` therefore does not reach them. A relayed call is bound to an approval ticket that
Cerea mints when the owner answers a card for exactly that op and those fields (`send`, `read`,
`spawn`); there is no `cancel` or `delete` op, no ticket shape for one, and no card text for one.
Adding them would be a new destructive remote power, and by ADR 0121 it would always be a card (a
remote session is never a delegate), which is the opposite of the decision here. So:

- the call is refused for a `<computerId>:<sessionId>` target ("clean it up there");
- a cleanup does not skip remote children silently. The caller's galopin now records, durably,
  each session its agent started on another computer (`RemoteKids`, in the report state: computer,
  id, title), because it had no other record of them (they carry no local marker and report
  nowhere). A cleanup of a session lists the remote children of every session it deleted:
  `on <computer>: "<title>" (<computerId>:<sessionId>) not cleaned up from here; clean it up
there`. The record is dropped once reported.

If the owner later wants a remote cleanup, it is its own decision: a new relayed op with its own
card, never an extension of this one.

## Threat model

The risk is a prompt-injected agent deleting work. The bounds:

- **Only what it started.** The set is its own descendants, derived from markers galopin wrote at
  spawn time, never from anything the model says. A model cannot name its way into a session it
  did not create: the target is checked against the tree, not trusted.
- **What was done already reached the spawner.** A delegate's final message is delivered to its
  spawner by report-back (ADR 0099) before any cleanup is sensible; what a delete loses is the
  delegate's transcript, not its result. A user's own sessions, and anything the user started, are
  never in a tree (a user-started session has no marker).
- **The caller cannot delete its own parent, siblings or itself**, so a helper cannot remove the
  session that is supervising it, and a compromised delegate cannot remove its spawner's other
  work.
- **The owner's controls still win.** A local `--deny agents` refuses it at the machine and, as
  every agents key, caps it in the session's rules; Plan refuses it; the spawn limits (depth two, three
  live) already bound how big a tree can be.
- **Visible.** The transcript card names what was cleaned up and what was not, and every use is in
  `audit.log`.
- **What it cannot be used for:** deleting anything that is not a descendant, stopping or deleting
  a user's session, or anything on another computer.

The accepted cost is that a descendant's transcript can be lost to a bad instruction inside the
tree. The tree is, by construction, work the agent itself created for the same user and already
holds the result of.

## Consequences

- Cerea shows a "Cleaned up ‹title›" card in the parent's transcript with the list of what was
  stopped and deleted (and what was not), so the user sees what happened. The deleted sessions leave
  the workspace's session list on its next refresh (the tree polls the machine; there is no push),
  with no stale row after that.
- A session deleted by an agent is not removed through Cerea's own delete route, which also
  deletes the session's chat attachments. A delegate the user never opened has none; one the user
  attached files to keeps them until a sweep (not built; the attachments are keyed to a session
  that no longer exists and are unreachable).
- `ToolHost` gains `ForgetSpawnMarks`; a user's own delete of a spawner still leaves its delegates'
  markers (as before).
- ACP agents with no permission state in galopin (no `RuleHost`) cannot use the tool: the decision
  cannot be made, so it is refused rather than guessed.
- Not built: a bulk "clean up everything I started" without a target, and cleanup of a task
  subagent (opencode's own `task` children go with their parent session already).
