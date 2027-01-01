# The /code panel and agent sessions

## The chat drives agent sessions (ADR 0106)

The chat can start, prompt, read and stop coding sessions on the user's own machines; the decision record
is `docs/adr/0106-chat-drives-agent-sessions.md` in the ai-stack repository, the operator view is
"Starting agents from the chat" in `docs/agent-delegation.md`. Where it lives:

- `src/lib/server/textGeneration/builtinTools/agentSessionTools.ts`: the six builtins
  (`agent_sessions`, `agent_start`, `agent_send`, `agent_read`, `agent_stop`, `agent_delete`) and `runAgentSessionTool`, the one body
  behind both the tool's `execute` and the approval click (`mcp/resumeElicitation.ts`, which re-runs
  an approved `agent_start`/`agent_send` as the person). Enablement is `agentSessionsFor`, resolved in
  `runMcpFlow`. Approval gating of the two acting tools is in `toolInvocation.ts`; `agent_read` is in
  `EXTERNAL_BUILTIN_TOOLS` (`untrusted.ts`).
- `src/lib/server/code/agentSessions.ts`: the session-starting code **shared** with the scheduled
  executor (`scheduleAgentExecutor.ts`): create/reuse, mode/model, the permission word, the prompt.
  Change it there so the two cannot drift.
- The user's defaults for new sessions (`sessionStartStep`, `sessionStartModel`, ADR 0106 amendment
  2026-12-14): `agentReview.ts` (`sessionStartDefaultsFor`) and `startSession` in `agentSessionTools.ts`
  (`sessionModel`: a model named in the call, else the computer's default delegate profile, else
  `sessionStartModel`, else the computer's own. It starts nothing when the computer does not offer the
  default, and lists what it does offer).
  There is no per-project target.
- The shapes both sides share: `src/lib/types/AgentSession.ts` and `MessageAgentSessionUpdate`.
- `agent_stop` reaches only sessions the conversation started or prompted (its stored cards or audit rows,
  including a start that failed after creating the session and a prompt that got no answer), so it is not
  approval gated. It has the shape of `stopAgentWork` for one session and its subagents: cancel (subagents
  deepest first, the session last), then refuse only the asks still listed, and report stopped only after two
  quiet looks `stopPassTiming.waitMs` apart. What it cannot read, or more than 30 subagents, is unknown, never
  quiet. The whole call has one deadline. `chatWake.ts` forgets the session for this conversation only
  (`forgetSession`), and nothing when nothing was running. It has no archive: galopin's `session.archive`
  is its delete.
- `agent_delete` (owner decision: no approval) reaches only sessions the conversation **started** (a `started`
  card or an `agent.start` row), and refuses one another conversation prompted (`agent.send` rows and `prompted`
  cards), checked again as the last thing before the delete, right after a last look that the session is
  still idle. In a turn the user did not send (a scheduled run, a woken chat, and the resume of either after
  an approval card) it refuses after the access and sign-in checks, before it looks up the session, stops
  anything or writes an audit row. Not covered: once the user answers, on the web page, a question that a connector or
  the assistant (`ask_user_question`) asks in such a turn, it counts as the user's. One deadline covers the reads, the stop and the delete. Work running is stopped by `agent_stop`'s own `stopWork`; anything short
  of stopped deletes nothing. The delete itself is `code/deleteSession.ts`, shared with the panel's delete and
  archive routes (run tokens, attachments, review marks, origins, file copies). It emits a `deleted` `agentSession` update, which
  the chat's earlier cards read and the side pane's lists drop, and writes an `agent.delete` row. What the
  deleted session had started stays the chat's: each gets a row of its own (`adoptStartedSessions`).
  A deleted chat's sessions are removed by `code/sessionRemovals.ts` ([public-api.md](public-api.md)).
  The panel's and `/api/v3`'s delete of a session a chat owns keeps what it started the chat's too, best
  effort (`deleteCodeSessionForPanel`). They write no audit row.
- Whether a session is there is asked with `lookUpSession` (`code/sessionRemoval.ts`): galopin goes on
  tracking a deleted session, so "gone" arrives as the engine's own refusal; `not_found` means only
  that galopin does not track the id, so the sessions are listed again before it counts as gone. A listing
  that is not whole (`complete: false`, `fromMemory: true` for an engine that cannot list, or `unavailable` with `reason: listing_incomplete`) makes it unknown.
- "Deleted" is said only when the engine confirmed it: `session.delete` answers `{confirmed: true}`
  (PROTOCOL.md §6). An older galopin answers `{}`, which counts on opencode only; elsewhere the delete is
  reported as unconfirmed and the delete itself removes nothing Cerea holds (the sweep
  of file copies, `agentSessionSweep.ts`, can still remove them after 7 days if the machine no longer
  lists the session and `session.get` answers `not_found`). galopin deletes on ACP engines with
  `session/delete`, on Vibe with its `_session/delete` extension, and otherwise answers `unsupported`.
- A saved default model is matched to a computer's list with `findOfferedModel` (`utils/activeModel.ts`).
- The model may name a computer by its name or its id (`namedDevice`). A name that several computers
  share is refused with their ids, and an unknown one with the user's own computers; an id is never
  corrected. The approval gate settles the computer before it asks (`BuiltinTool.pinTarget`), so a
  rename between the card and the click does not move the call, and a wrong one opens no card.
- Rules to keep: only the caller's own devices (any other id reads as not existing); the 7-day
  sign-in refusal; `agent_send` never changes a session's permission word; every start, send, stop
  and delete writes an audit row with the conversation id.

## A chat's sessions: one place to answer, and the side panel

- `src/lib/stores/codeAsks.svelte.ts` is the only reader of waiting approvals and questions and holds both
  answer paths. Every surface subscribes with `useCodeAsks()`: one poller per page, and at most one tail
  stream per waiting session while the event stream is not healthy. Each computer is read on its own, with a
  40 s limit, and its answer shown as it arrives. Do not poll `listPendingApprovals` from a component.
- `CodeAskCard.svelte` draws one ask, for the inbox and for `AgentSessionCard`. Only the newest card of a
  session in the owning chat has buttons (`utils/agentSessionChat.ts`, set by `ChatWindow` alone), and none
  while the side panel shows that session.
- The side panel is `AgentView` with `embedded`, under the sidePane view `agentSession`. Embedded, it must not
  read or change the page address, open panes, set the phone header, claim the chat's artifacts context or
  share the chat's draft and quotes. Keep that in mind when adding to `AgentView`.

## Background commands count as work

An opencode shell command can outlive its turn. galopin reports a session's own commands as
`Session.background {running, persistent}` and as the `background` event (snapshots do not carry
it); `childSummary.running` includes subagents whose commands still run. `utils/sessionWork.ts` is
the one rule: `childSummary.running > 0 || background.running > 0`; `persistent` never counts, and
galopin moves a command older than 6 hours there, so Cerea keeps no clock. Where it applies:
`sessionState` and `busyReason` (the scheduler waits; `agent_send` leaves commands out),
`push/watch.ts` (the held end), `code/agentFeed.ts` (the root reads `running`), and the sidebar and
card states. The open session's own state, composer and Stop stay the turn's. `agent_stop` and
`stopAgentWork` cancel with `background: true`.

The result comes back as a synthetic `<background-result kind="shell" id state command>` part.
Nothing in it is escaped, and a command that exits non-zero is still `completed`, with a last line
`Exit code: N`: `parseShellResult` (`code/machineTimeline.ts`) reads both.

## Plan, modes and failed turns

- `plan` and `build` are opencode's agents. A newer galopin turns `plan` into the permission step
  `deny` on an engine without one; an older one ignores the word. So every path that starts or reuses a
  session and then applies a step uses `planHeld` / `holdPlan` (`code/agentSessions.ts`): Plan asked
  for and another `modeId` came back means `deny`, before any prompt, or the call fails. A step the user
  picks later on an existing session is not held. A schedule stored with `plan` is always on `deny`.
- Which engine a mode control is for: `utils/engineModes.ts`, from `agent.provider` or the device's
  backends.
- A turn's `error` event keeps its reason through the `idle` that ends the turn, until the next
  `busy` (`code/machineTimeline.ts`). An assistant message carrying `error` shows it once.

## The /code Agents panel

`agent/PROTOCOL.md` is the wire protocol, binding for both this app and the Go
agent, `galopin`, which lives in this repository as `agent/`. Coding agents run on
**the person's own machine**, supervised by one binary that dials **out** to
this deployment over WSS with its own OIDC credential — no relay in between,
nothing at rest in Cerea can reach the machine. `docs/code-panel.md`
is the operator guide, `docs/agent-machines.md` the user's getting-started page, `docs/agents-panel.md`,
`docs/agent-permissions.md` and `docs/agent-delegation.md` the user's pages, `docs/galopin.md` installing and
running `galopin`, and `docs/agent-engines.md` the engines; what matters when changing the code:

- **`CODE_AGENTS_ENABLED` must be exactly `"true"`.** Off hides
  **Computers** and **New session**, 404s `/code` in `+page.server.ts`, and refuses the
  pairing endpoints as a backstop.
- **The machine link is a raw WebSocket upgrade, not a SvelteKit route.**
  `server.js` (production) and `vite.config.ts`'s dev plugin both forward
  `GET /api/v2/code/machine` upgrades to a function the app registers on
  `globalThis[Symbol.for("cerea.machineUpgrade")]` from `initServer()`
  (`src/lib/server/code/machineServer.ts`). It never reaches
  `hooks/handle.ts` at all.
- **The bearer is validated locally, never via userinfo.**
  `src/lib/server/code/machineAuth.ts`: JWKS from the issuer's discovery doc
  (cached), `iss`/`aud`/`azp`/`exp` checked, `sub` mapped to a Cerea user the
  same way the login callback does. No user → the upgrade is refused with a
  plain HTTP 403 before it completes.
- **The registry (`src/lib/server/code/machines.ts`) is a plain in-process
  `Map`, lost on restart.** `MachineLink` is cheap to construct for any
  device id — every method looks the live connection up at call time, so a
  link for an offline machine rejects instantly (`unavailable`), never hangs. Pairing happens on first `hello` (a `pending` row); a browser
  confirm flips it to `paired` and pushes a `status` frame down the socket —
  a fresh human approval of every new machine. Revoke tombstones the row
  (`status: "revoked"`) rather than deleting it, so a reconnect under the
  same `machineId` is refused.
- **The browser never reaches the machine directly.** Every call goes to
  Cerea, through `MachineLink`. The forwarder is one route file per
  resource under `routes/api/v2/code/v1/` (ADR 0165), each mapping one
  permitted browser path to exactly one typed op (spec §6); the paths, query,
  bodies and answers of all of them are the contract in `src/lib/codeContract.ts`,
  which the client modules under `src/lib/code/` call through `call(entry, input)`. `routes/api/v2/code/[...path]`
  only refuses what no route serves.
  Every route file exports only `codeRoute(...)` handlers and `fallback = codeFallback`
  (`__tests__/route-wrapping.spec.ts` checks it), so no handler skips `requireCodeAgents`.
  A route file matches `%2F` only inside one path segment, so an id with an encoded slash
  (`v1/workspaces/w1%2Fagents`, `v1/agents/a1%2Fcancel`, `v1/terminals/t1%2Fname`) is a 404.
  The old catch-all decoded the path first and served these; the narrowing is deliberate and is
  recorded in the characterisation spec's `UNKNOWN_PATHS`. A trailing slash is Kit's own 308
  before any hook. In `npm run dev` (`CHECK_RESPONSES`) a machine answer that is off the contract
  becomes a 500 by design; a production answer is never checked. The spec harness
  (`__tests__/forwarder.ts`) ports Kit's ranking, and `routes-characterisation.spec.ts` checks it
  against Kit's own router (`create_manifest_data`, `find_route`), imported by path from
  `@sveltejs/kit/src`. Timeline streams, pairing hooks and
  anything beyond one backend's sessions are deliberately absent; read the
  header of `src/lib/server/code/panel/route.ts` before adding anything.
- **The SSE bridge is cursored on the machine's own `epoch`/`seq`**
  (`server/code/timelineBridge.ts`, which `agents/[id]/stream` and `/api/v3/agents/events` both
  use: [public-api-agent-timeline.md](public-api-agent-timeline.md)), not an invented replay counter — an
  epoch change (the machine's process restarted) sends a `reset` frame down
  the _same_ update channel `consumeAgentUpdates.ts` already parses, and the
  connection's listeners migrate across a machine reconnect
  (`machines.ts`'s `onHello`) rather than going silently stale.
- **The bridge ends its history replay with a `historyDone` frame**
  (snapshot + seam, before the live tail), and, just before it, a
  `historyMeta` frame when the snapshot was paged (below). Both are
  Cerea-internal — no machine ever sends them, PROTOCOL.md does not know them —
  and the agent view gates its
  first paint on it (`ChatMessageColumn`'s `historyPending`): the transcript
  folds behind a loading skeleton with the turns unmounted, then mounts once
  and lands at the bottom before paint. Folding into the rendered list was
  the real cost of opening a long session (1,000 messages: ~2 minutes to
  first content, measured); the gate also makes the landing independent of
  whatever the reader did while waiting, because a skeleton cannot scroll.
- **A long session arrives as its newest page, and older pages load on
  scroll.** When the machine advertises `historyPaging`, the bridge asks
  `session.sync` for only the newest 40 messages (`SNAPSHOT_PAGE_LIMIT` in
  `server/code/timelineBridge.ts`) and sends `{type:"historyMeta", hasMore,
before?}` ahead of `historyDone`; without the capability (an older galopin,
  or an ACP backend) the snapshot is whole and no frame is sent, so nothing
  pages. `AgentView.svelte` keeps `historyHasMore`/`historyBefore` from it and,
  when the reader scrolls within about a screen of the top, fetches
  `GET v1/agents/:id/history?before=&limit=` (the forwarder's `session.history`
  route, pages of 40, converted by the same per-message code as the snapshot)
  and prepends the page through the column's anchored prepend, so the visible
  message does not move. One fetch at a time; one started before a rebuild
  (rollback, new epoch) is discarded. When a `reset` or a fresh replay brings
  a newest page again, the older messages on screen stay if it joins them
  (`utils/keepOlderMessages.ts`: same ids in the same order, the join at the
  page's start, or at its first prompt when the screen already has all of the
  turn above it); otherwise, and when in doubt, they are dropped and page in
  again, as when one running turn fills the whole new page. The head of the list says "Loading
  earlier messages…", "Couldn't load earlier messages. Retry" or "Start of the
  session".
- **Recent sessions reopen from an in-memory cache, then refresh.**
  `stores/agentTranscriptCache.ts` keeps the last 8 sessions (newest 400
  messages each, plain snapshots, memory only, never localStorage) saved on
  leaving a session and at `historyDone`. A hit renders at once with no
  skeleton, folds the fresh replay into a separate `$state` array
  (`staging`), and swaps it in at `historyDone` through the column's
  `replaceWithAnchor` (the very array the fold keeps appending to). Until the
  swap the copy is display-only: no paging, retry/edit or fork, and a
  permission card refuses to answer. A rollback/undo, a new epoch, deleting
  or archiving the session, and sign-out invalidate it.
- **A provider retry is shown, not hidden.** opencode's `retry` status
  (PROTOCOL.md §7: `retry {attempt, message, next?}`, also `Transcript.retry`
  in a snapshot) becomes a running turn carrying `retry` (`machineTimeline.ts`
  `statusToTurnState`), and `RetryNotice.svelte` renders "Retrying — <provider
  message> (attempt N, next try in S s)" under the transcript while the turn
  runs, so a rate limit does not read as a hang. A galopin without the field
  shows a plain running turn.
- **Tool-output images are references, never bytes on the stream.** A tool
  part lists `attachments` (`sha256`, `mime`, `size`); `machineTimeline.ts`
  maps them to `{type:"image", url}` blocks pointing at the forwarder's
  `v1/agents/:id/attachments/:sha256` route, which calls `session.attachment`
  and judges the bytes itself (`server/code/toolImages.ts`: magic numbers, not
  the claimed mime; ≤50 megapixels; ≤8 MiB; must hash to the sha). Nothing is
  persisted in Cerea. SVG is never inline.
- **The panel owns mutations, the pane owns display.** `CodeNavTree.svelte` has
  every dialog and every write; `CodePanel`/`AgentView` render whatever
  `?device=&ws=&agent=` names, and a new address remounts the view. Removals
  confirm, then redraw from the machine's answer — never an optimistic
  splice, because the machine owns the listings. The paired-device list
  itself is one shared poll (`#lib/stores/codeDeviceList.svelte.ts`) — do not
  reintroduce a second one alongside it.
- **The machines and sessions list outlives the tree (stale-while-revalidate).**
  The device list (`codeDeviceList`) and each device's workspaces and sessions
  (`stores/codeTreeCache.svelte.ts`) are module state, so returning to `/code`
  draws the last list in the first frame, with no loading state. Entering the
  panel re-reads only what is older than 8 s
  (`CODE_LIST_STALE_MS` / `CODE_CACHE_STALE_MS`); focus and app-resume re-read at once; the lists
  follow the event stream while the panel is open (below). Every read folds in place
  (`utils/reconcileById.ts`: unchanged rows keep their objects, so keyed rows
  do not re-render). A failed tree read keeps the rows and flags the device
  "Offline." above them. The cache is per person: `NavFooter`'s sign-out calls
  `clearCodePanelCache()` beside the drafts, `bindCodeCacheOwner(user.id)`
  empties it on an account switch, and a stale sign-in drops it.
- **Lists follow the event stream.** `stores/eventFeed.svelte.ts` holds at most one
  `GET /api/v3/events` per tab, open only while a store subscribes and the tab is shown. The
  stream keeps no history, so every snapshot (first, reconnect, after 20 s of silence) makes
  each store read everything. Otherwise an event re-reads only what it names: the computer list
  (`computer`), one computer's sessions (`agent`, `computer`), one computer's asks
  (`agent_approval`), the browsing approvals (`approval`), and the schedules badge
  (`schedule_run`, only if something else has the stream open). Reads are one at a time per
  computer or list, with one more if something came meanwhile.
- **The polls stay behind it.** Every 8 s without a healthy stream (not connected, refused,
  an older server, an old sign-in), about once a minute with it. Only a read that succeeded in full
  counts towards the minute: after one that failed, was cut off or was thrown away, the next tick
  reads again. Two things keep 8 s with a healthy stream: a computer with a session running or
  waiting (its asks, since a computer whose event buffer fills drops events and the server only
  asks it again every 3 minutes; its tree, since the stream says nothing of sub-agents, titles'
  age or modes), and a computer whose tree is offline or not whole. News of a computer that
  nothing on screen wants is not read; its tree is read at the next tick once something does. Events ask for a computer's
  tree at most every 2.5 s; asks are never held back. A network change (`online`) opens the stream
  anew, at most once per 3 s and without resetting the wait after failures.
- **Connections.** Without HTTP/2 a browser allows six per host, over all windows, and two
  windows that follow a reply would already leave none for a save. So the stream opens only when
  the page came over HTTP/2 or later (`nextHopProtocol`); otherwise the polls keep their 8 s. A
  proxy that speaks HTTP/1.1 to browsers, or a plain `http://` address, means no stream. A healthy
  stream replaces the two background tails of waiting sessions (`codeAsks`), so a tab holds no
  more long-lived connections than before when something waits, and hidden tabs drop it.
- **The sidebar's Projects tree outlives the branch (stale-while-revalidate).**
  `ProjectsBranch` is remounted with the sidebar, so its projects,
  per-folder chats and open/closed state live in
  `stores/projectsTreeCache.svelte.ts`, not in component state. A remount
  draws them in the first frame with no loading row; a read runs only
  when older than 8 s (`PROJECTS_CACHE_STALE_MS`) and folds in place
  (`utils/reconcileById.ts`). A failed read keeps the rows. Only the caller's
  own chats are in it (the endpoints list nothing else). `NavFooter`'s sign-out
  calls `clearProjectsCache()`; `bindProjectsCacheOwner` empties it on an
  account switch and never binds on the server.
- **The agent view is the chat's own machinery.** `ChatMessageColumn`,
  `ChatInput`, the approval card, the shared side pane. That is what makes
  live updates arrive by construction; a bespoke stack here would be a second
  thing to keep working.

## The change review (backlog C221, "IDE-lite" part 2)

What the agent changed in a turn, reviewable, with Keep, Revert and "Ask about this". The pieces:

- **galopin `session.changes`** (`agent/changes_dispatch.go`, `agent/internal/turnchanges`; PROTOCOL.md §6; capability
  `sessionChanges`). The prompt op (and the first `busy` of a turn galopin did not start) calls `turns().Begin`, which
  snapshots the workspace as a git tree built in a private copy of the index (`GIT_INDEX_FILE`, `add -A`, `write-tree`),
  seeded from the real index so only what differs is hashed. `observeEvent` feeds each event to `observeTurn`:
  message ids go to the open turn, `idle` ends it (a second snapshot). The answer is `diff-tree` between the turn's two
  trees, with the blobs read through `cat-file` (256 KiB cap, NUL means binary). Denied (`fileDeny`) and protected paths
  are listed and never read. A turn is addressed by any message id it produced; with none, the session since its first
  recorded turn. Fallbacks, by `source`: `events` (not a git work tree: the engine's `Differ`, whole session),
  `uncommitted` (a message galopin never saw, or after a restart: `checkout.Diff` against HEAD). It never touches the
  user's index, stash or refs; the unreachable objects are git's to gc. Steered and queued prompts join the open turn.
  The record is in memory (64 turns per session; a snapshot is bounded to 20 s).
- **Cerea.** `GET v1/agents/:id/changes?messageId=` (forwarder rule, the stale-session guard sample) parses the answer
  with `sessionChangesResultSchema` (every optional field nullish: the gateway nulls them) and maps it to `CodeChanges`
  (`types/CodeAgent.ts`). A device without `capabilities.sessionChanges` is answered from `session.diff` and flagged
  `legacy`, which the pane turns into "update galopin"; old Cerea with a new galopin never asks the new op.
- **UI.** `AgentDiff.svelte` is the review (list, file sheet, hunks, Keep, Revert, ask); `utils/diffHunks.ts` is the pure
  part (hunks from `diffLines`, `applyReverts`, `quoteBlock`). `AgentView` passes the turn (`reviewMessageId`, set by
  **Review changes** in the transcript's message actions, on the last assistant message of a finished turn) and the
  composer's `fileSaveBlock`. Keep and the reverted hunks are marks stored per user in
  `codeReviewMarks` (`server/code/reviewMarks.ts`; unique on user, device, session, turn, path; routes
  `GET/POST v1/agents/:id/review-marks`; optimistic in the UI; deleted with the session, merged and erased with the
  account through `userKeyedCollections`). Hunks are named by a stable key (`Hunk.key`: hash of position and changed
  lines) and the file-level marks by a hash of the before/after, so a mark survives a reload and does not apply to a
  different diff. The turn is the reviewed message's id, so two messages of one turn do not share marks.
- **Revert** reads the file (`files.read`), compares it with what the review believes is on disk (the agent's text, or
  what a revert wrote), and writes the rebuilt text with `files.write` and the revision read. A mismatch or a
  `conflict` is the "changed after the review loaded" message; nothing is overwritten. A created file is reverted by `files.delete` (POST `v1/workspaces/:id/files/delete`, the write gates plus
  `fileDelete`; in-pane confirmation, same conflict check); a deleted file is recreated (`baseRevision: null`).
- **Ask about this.** `stores/composerQuote.svelte.ts` queues a quoted block per composer draft key; `AgentComposer`
  appends it to its draft (never sends). The file viewer (`CodeFileViewer`) offers it for a selection too.

## Relayed coordination (ADR 0121)

An agent on one of a user's computers lists, reads, messages and starts sessions on another of the same user,
through Cerea. The wire contract is `agent/PROTOCOL.md` section 11; this is the map of the code and its traps.

- **Where it lives.** galopin: `agent/agenttools_relay.go` (the caller: remote forms of the four tools, the card,
  `coord.*` calls), `agent/relay_target.go` (the target: the `coord.*` requests, the peer envelope),
  `decide.CoordinationFor(..., relayed)`. Cerea: `src/lib/server/code/machineCoord.ts` (the call handler, the
  order of checks is the ADR's section 3), `code/relay/` (`tickets.ts`, `limits.ts`, `facts.ts`, `cards.ts`,
  `views.ts`, `hash.ts`, `switch.ts`, `boot.ts`), the reply route, `ToolApprovalCard.svelte`.
- **The ticket is the enforcement.** Cerea, not the asking galopin, decides that a call may happen: the ticket
  is written when the relay `permission.asked` arrives (`push/watch.ts` holds the ask, `relay/cards.ts` records
  it) and consumed once by the call (`consumeTicket`, an atomic delete). It is minted by the HTTP
  `permission.reply` route (`approveTicket`) or, with no card, by `settleTicket` for a rule or the approval model;
  either way before forwarding, and revoked or returned when forwarding fails. Never mint in
  `MachineLink.permissionReply`: every reply goes through it. A test that fails without each guard is in
  `machineCoord.spec.ts`, `relayTickets.spec.ts` and `relayRules.spec.ts`.
- **Who answers** is `relay/policy.ts`, from Cerea's own `codeAudit` rows, never the computer's report
  (Allow and Auto run, anything else is a card): a step with no record that the user chose it is a card. A scheduled run
  writes that record only for a step a person saved (`Schedule.permissionWrittenBy`). The approval model does
  not judge these calls, and both computers need `relayedByRule`.
- **The card is Cerea's record.** `withReviewNote` (the one place every card, inbox row and re-sent ask passes
  through) replaces a relay ask's title and metadata with `relayRequest`'s; a relay ask with no record draws as
  "cannot be approved from here". Do not render a relay ask from request metadata anywhere new.
- **Names come from Cerea's own reads** (`relay/facts.ts`): device names from `codeDevices`, workspace and session
  from each computer's own `session.get` and `workspace.list`; the call frame's `caller` and a card's metadata are
  never used for a name or an owner.
- **Counters live in Mongo** (`codeRelayEvents`, `codeRelayTickets`, `codeRelayLedger`), checked and written one
  owner at a time in this process. The deployment is single-replica for this feature; `CHAT_REPLICAS` only words
  the error and the start-up warning.
- **Adding to the protocol** means the fixtures too (`agent/protocol-fixtures`, `calls/coord.*`, `ops/coord.*`),
  `COORD_ARG_SCHEMAS` in `machineCoord.ts`, and the galopin side's `callOps` list in `protocol_fixtures_test.go`.

## A subagent's first ask (galopin)

A subagent has no selector: every ask of it is decided by its root's word, found through the tree edge the
materializer learns from the child's session event or its parent's task part. That edge normally arrives before
the child's first ask. When it has not (galopin restarted, the SSE stream was cut, a late event), the child reads
as a root on the default Ask: its first ask shows a card under an Allow root, and under a Plan root it asks
instead of being refused. So the ask filter (`installPermissions`, which runs inside event application and
must not do I/O) asks `Materializer.TreeKnown`: when the top of the session's chain has not had its own record seen,
it consumes the ask and a goroutine (`decideHeldAsk`, `permissions_tree.go`) reads the session's record, and its
parents', with `GetSession` (`askTreeWait`, 5 s; one reader per session), then decides it as any ask: reject and once
are answered, a card is put back through `Materializer.ReleaseAsk` (no second filter pass). A record that cannot be
read leaves the session marked as top-level (`MarkTreeKnown`, so its next asks are not held again), which fails toward
a card. The same mark settles a chain deeper than the 8 records read for one session (`maxTreeDepth`). A parent learned from a
record is tracked with no directory (only the asking session is known to live in the ask's directory).

A held ask is registered with `Materializer.HoldAsk`. If the backend's reply for it arrives while it is held (a session
aborted) or `WithdrawPending` runs (opencode restarted), the id is marked, and `ReleaseAsk` then shows no card for it,
decided under the materializer's own lock so the reply cannot slip between the check and the card; an ask answered by
galopin ends its hold with `DropHeld` Holds are counted per id and the mark is kept, so the same ask passing the filter twice (a re-delivered event, the sync sweep) does not forget that it was answered. `MarkTreeKnown` gives a top the asking session's directory only when the top is that session; a top known only from a link gets none. Nothing here changes what a word allows: Plan, the machine's deny list, the floor and the exceptions are
read by `decideAsk` exactly as before. Tests: `agent/subagent_first_ask_test.go`.

## Allow never asks (galopin)

Owner decision (galopin's trust model): "Allow is allow, full stop". `decide.Decide`, right after the two refusals
(`OwnHit` → `floor`, the machine's `--deny` classes → `deny`), returns `Once` (step `allow`) for a session on Allow
that is not Auto; every lift to a card after that point (credential stores, a secret leaving the machine, git
internals and CI configuration, loop alerts, the secrets class) now applies only to Ask and Auto, and Plan refuses as
before. In `permissions.go` `decideAsk` answers galopin's own `gp_` asks `once` on Allow too, except a relayed call to
another computer (`metadata.relay`): Cerea holds the ticket such a call needs (ADR 0121) and answers it from the
user's settings, so a local automatic answer would only make the call fail. The question tool (`OwnAskUser`) is untouched. A
schedule's Allow runs as Auto (Cerea maps it), so unattended runs keep their cards. The text below describes what Ask
and Auto still do.

On Ask and Auto, reading a `.env` is not the problem, secrets going out are.

- **Local access.** `decide.Decide`: when the request is `sensitive` only because of a `.env`-ish name (`Classify`'s read
  card, `bashSensitive`; `isSensitive` is case-insensitive), has no `SecretHit` (credential store, `/proc/*/environ`,
  overflow, `CDPATH`) and no leak, and the session is on Auto, the secrets class is dropped for the mode
  answer and the label (`without`) and `sensitive` is cleared, so the request is judged by its other classes: Auto
  runs it when the map runs them, an in-project read is an ordinary read. The deny check still sees the
  full class list (`--deny secrets` refuses a `.env` read), and Ask and Plan are untouched (card, refusal). The file
  explorer's and `@file` lists (`policy.DefaultFileDeny`, `PromptSecretDeny`, `--file-deny`) are not asks and were not
  touched. `AskAlwaysOK` and `exception-ask` are unchanged.
- **Going out.** `SecretValueLeak` (C73) keeps its value search and gains `outboundFileLeak` for a bash line that
  `outbound()` finds: any word (also the half after `=` or `:`, so `f=@.env`, `-d @.env`), symlink-resolved path or glob
  that is `.env`-ish (URL words excluded: a URL's path is not a local file), or a word the analysis could not follow
  that shows no text (`$f`, `"$(…)"`, `a.blind`) or whose literal starts with `@` or `<` (with the outside row on
  **Secret rules** a computed word is blind only where `envblind.go` says, below), is a `SecretLeak` with key
  "the file itself" (or "a word galopin cannot read") and the file's base name, never a value. Every word is also
  tried as its parts after each `=` or `:`, with a leading short option (`-d@x`), `@` or `<` removed and cut at `;`
  (`outVariants`: curl's `f=@.env;type=text/plain`, `-d@$F`, `--data-binary=@$F`), and an unfollowable word whose known text
  has a part starting with `@` or `<` is blind (`blindFileRef`). A dotfile glob that can match `.env` (`.e*`, `.*`) counts.
  On a line with `-exec`/`xargs`, `{}` is blind. **Only with Secret rules** (`Request.SecretRules`, set by `Decide` from
  `State.SecretRules`; every other row keeps `a.blind`, the earlier rule), `envblind.go` replaces `a.blind`: a computed word counts only (b) as a redirect source (`< $F`, a here-string that reads one), (c) as an operand of a tool that sends files (scp, rsync, tar, rclone, aws s3 cp, gh gist/release, ...; a `host:path` or URL word is a destination, and the value of a non-file option such as `scp -P $PORT` is skipped) or as the value of a file option (curl -T, wget --post-file, gh --body-file, mail -a), and (d) on the left of a pipe into an outbound command when the left command is a reader (`readerCmds`). `git push origin $BRANCH`, `gh pr view $n`, `--body "$(…)"` are not blind. A line with a tool that sends folders (`dirTools`: rsync, scp, tar, zip,
  aws, gsutil, rclone, kubectl...) also searches every folder it names with `workspaceEnvFiles` (the folder and one level
  down, placeholders skipped; `dirLeakKey`); git is deliberately not a dir tool. The outbound list (`outboundRe`) covers
  every `gh`/`glab` command and the mail, sync and deploy tools; `python -c`/`node -e` text is not scanned (a documented limit). `Decide` makes any leak
  a `secret-value` card in every mode but Plan/deny/floor (which refuse first). The card's wording is the existing
  "contains the value of {key} from {file}" for a value, and for the keys that name no value, what was seen
  (`lib/utils/secretNote.ts`). Who answers that card on Auto
  is Cerea's choice, not galopin's: the approval model if the user has one, else the user
  (`docs/dev/reviewer-context.md`). On a root on Secret rules the card is stamped with the class and leak `Decide`
  found (`cardFinding`, `permissions.go`); otherwise with `ClassOf` and the value guard. A credential store in an outbound line is already a card
  through `SecretHit`. Known gap, stated in the user docs: a program that reads the file and sends it itself.
- **Secret rules (C175, ADR 0107 amendment).** The outside-access row of the Auto map has a fourth word, `rules`
  (`decide.AutoRules`; `sanitizeAutoClasses` keeps it for the `outside` class only, any other word or class is `ask`;
  `hello.machine.capabilities.secretRules`). `AutoRunSet` counts it as running the outside class and
  `AutoSecretRules` sets `State.SecretRules`. **The rules run only with that value**: with Approval model, You (`ask`) or Runs
  (`run`) on the row nothing below applies and the row behaves as before (`TestOtherRowValuesDoNotApplySecretRules`).
  With it, `Decide` (1) sets `Request.SecretRules`, so the computed-word narrowing above applies; (2) drops the secrets
  class for a credential store (`credentialHit`: `~/.ssh`, `~/.aws`, gcloud, kube, `/proc/*/environ`) exactly as it
  already does for a `.env` name, so reading or editing one runs by the request's other classes (a command that cannot
  be checked, `CDPATH` or too large, stays a card; galopin's own files stay refused); and (3) makes a credential store
  named on an outbound line a `secret-value` card (`SecretValueLeak`, key "the file itself": `scp ~/.ssh/id_ed25519
host:`). A `.env` or credential file sent by name, a folder holding a non-placeholder `.env` (folder and one level),
  and a secret's value written literally stay `secret-value` cards in every mode, as before. Known limits (user docs):
  a program that reads the file and sends it itself, `find -exec`/`xargs` `{}` (a card), `curl -d "$(cat $F)"`,
  a symlink swapped between the check and the run.
  A credential store given as the value of a client's own auth option (`authuse.go`: `ssh/scp/sftp -i -F -o IdentityFile=…`,
  `rsync -e/--rsh`, `GIT_SSH_COMMAND`, `core.sshCommand`, `--kubeconfig`, `KUBECONFIG=`, `AWS_*_FILE=`,
  `GOOGLE_APPLICATION_CREDENTIALS=`, `--credential-file-override`) is replaced by a placeholder before that check, so it runs.
- **The analysis** reads redirect targets, here-strings, `for` lists and the call's own working directory
  (`Request.Workdir`, resolved by `workdirOf`: `~/x`, `$HOME/x`, `${HOME}/x` and a relative name). opencode puts `workdir` in the shell tool's input, not on the ask, so `addAskMetadata`
  (`internal/backend/opencode/v2.go`, also the REST listing path) copies `workdir`/`cwd` onto the ask metadata and the
  ACP adapter's `askMetadata` does the same from `rawInput`; `askWorkdir` (`permissions.go`) reads them. Tests:
  `internal/backend/opencode/v2_test.go` (through `handleSSEData`, the whole adapter), `internal/decide/bash_audit_test.go`,
  `agent/env_allow_test.go` and `TestSelectorAllowNeverAsksAndAskReadsTheShellWorkdir` (real opencode), `internal/decide/allow_test.go`.

For the user-facing wording of the three layers (galopin's word, the outgoing checks, the gateway's redaction and what it
does not cover) see `docs/agent-permissions.md`, "Secrets and `.env` files".

## Search and live refresh in the Files pane (ADR 0135)

`files.find` / `files.grep` (quick open and search in files) and `files.watch` /
`files.unwatch` (+ `files.changed` notices) are machine ops like the rest of
`files.*` (`agent/internal/files/search.go`, `watch.go`; PROTOCOL §9.3, §9.5).
Cerea's side: `GET /api/v3/workspaces/files/search` (`in=names` or `contents`), and one SSE route,
`routes/api/v3/workspaces/files/events`, which holds the lease and
relays `files.changed` (`subscribeWorkspaceNotices` in `machines.ts`). The
notices are lossy and unsequenced (§9.5), so this stream has no epoch/seq cursor,
unlike the agent stream: a reconnect re-lists. In the UI, `CodeFileSearch.svelte`
is a sheet over the pane, `utils/codeFileWatch.ts` owns the EventSource (closed
while the tab is hidden, backs off 2 s to 60 s, never polls), and `CodeFiles.svelte`
decides what a change means: list the folders named again, and `checkOpenFile` the
open file by its revision (a notice from its own save changes nothing; clean
edits-free files are re-read; a file with unsaved edits asks). Rules that must
hold: search honours the same gates and deny list as `files.read` and never
leaves the workspace root; a watch exists only while the pane is visible; the
audit rows never carry a query.

## Editor comfort, tabs and the git panel (ADR 0135 part 4)

**The editor** is `CodeFileViewer.svelte`: CodeMirror 6 and its extensions are imported on first use (the chat bundle does
not grow). The extension list is in one place: `@codemirror/search` (panel at the top, Mod-f; Mod-g is **go to line**, ours,
not find-next, which stays F3/Enter), multiple selections, bracket matching and `closeBrackets`, `foldGutter`,
`@replit/codemirror-indentation-markers` (the one non-official package: MIT, maintained, the only indentation-guide
extension there is), `highlightSelectionMatches`, and `@codemirror/autocomplete` with `completeAnyWord` added through
`EditorState.languageData` so it adds to, not replaces, the language's own sources. Looks live in `codeEditorTheme.ts`
(Cerea's `--color-*` tokens, so dark mode follows; panel inputs 16px and buttons 36px for a phone). The search panel's
words go through `EditorState.phrases` and the message catalogue. **Compare** and the git diff use `CodeMergeView.svelte`
(`@codemirror/merge`): side by side from 640 px of the view's own width, else `unifiedMergeView`; `AgentDiff` can use it with
its `sideBySide` prop.

**Tabs.** `CodeFiles.svelte` keeps the _shown_ tab's state in its own variables (`open`, `file`, `text`, `dirty`,
`externalRevision`) and the other tabs' in records (`stores/codeFileTabs.ts`, memory only, per `device:workspace`, emptied by
`clearCodePanelCache`). `snapshotActive()` stores the shown state into its record before anything else is shown; `showTab()`
restores it, handing the viewer the unsaved text as `resume` (the editor then opens already editing on it; undo history is
not kept across a switch). The viewer's `draftOut` is bound back so a snapshot has the text. The watch covers every tab's
folder; `checkBackgroundTab` marks a clean tab stale (read again when shown) and a dirty tab's `externalRevision` (asked when
shown). Closing asks in the page (`tab-close-prompt`), never `confirm()`; only leaving the pane or the page still uses the
browser's `confirm` (the side pane's guard is synchronous). A test that mounts `CodeFiles` must `clearFileTabs()` in
`beforeEach`, or the previous test's tabs come back.

**Git panel.** `git.*` machine ops (`agent/internal/files/git.go`, dispatch `opGit`; PROTOCOL §9.3): the machine's own `git`,
never a shell, literal pathspecs, no remote. Writes (stage, unstage, commit, branch create/switch) are audited without paths or
messages. galopin has no file settings; Cerea still gates on `files`/`fileWrite` for older ones. Commits run the repository's hooks like a terminal commit
(`CommitTimeout` 120 s, stdin closed, the message in a temp file, the process group killed on timeout); a failing or
timed-out commit is a `files.HookError`, which `filesErr` turns into `invalid` with `details {reason, output}` (the last 200
lines / 32 KiB), and the forwarder passes the details on for the panel's hook-output block. Expand (`SidePane` `expandable`,
`sidePane.expanded`) makes the aside absolute inside the `relative` row of `AgentView` / `WorkspaceScreen`. The forwarder routes are `git/{status,diff,branches}` (GET) and
`git/{stage,unstage,commit,branch}` (POST), gated by `requireGitAllowed`, which adds the save gates for the writes.
`CodeGitPanel.svelte` is a view over them; `utils/codeGit.ts` reads the status letters.

**The side pane on a phone (below 768 px).** `SidePane` is a full-screen dialog there (`100dvw` x the app's `--app-dvh`, safe-area
insets, no backdrop, no swipe) with its own bar: Back, title, the view's `actions`, Close. `sidePane.back()` takes one step back
inside the view (`sidePane.viewBack`, registered by the view with `setViewBack` and cleared with `clearViewBack` while it shows
something it was taken into: a file in `CodeFiles`, one file of `AgentDiff`, an older artifact version) or, for a view opened
out of the deliverables list (`sidePane.returnTo`), back to the list, and closes at the top; Close always closes, and both ask
`filesLeaveGuard` first. `utils/paneHistory.svelte.ts` keeps the phone's own Back in step with that: the pane holds 1 + `depth`
shallow-routing entries (`page.state.paneStep`, same URL); it pushes as the pane opens or steps and goes back over them (one
`history.go`) when it closes by any other way; a popstate below its count is a Back, which it turns into `back()` or `close()`
and, when the guard refuses, pushes the entry again. A reload leaves its last entry behind; `settleStalePaneEntries` (root
layout) goes back over it. Navigating away with the pane open leaves the entries (the URL changed; going back would leave the new
page). A view that draws its own header on wide screens passes `mobileTitle` and hides its title and Close below `md`.

## galopin sign-in and opencode wiring

- **Scopes.** `enroll` asks for `openid profile email groups offline_access`, narrowed to the issuer's
  `scopes_supported` (`openid` always stays; some providers answer `invalid_scope` otherwise). An issuer
  that does not list `offline_access` but lists the `refresh_token` grant is asked without it; a token
  response with no refresh token fails the enrollment.
- **The shim.** Engines hold a static key, so `serve`/`run` keep the refresh credential and proxy
  `http://127.0.0.1:41871/v1` (port bumped while occupied, then recorded), adding the bearer and
  `x-bill-to`. It refreshes at start and every 15 minutes. `invalid_grant` answers 401
  `enrollment_expired` (opencode does not retry a 401); transient refusals answer 502. State
  (`ok`/`expired`/`unreachable`) is in `status.json` and at `/galopin/health`. `auth login` rewrites
  the credential under the shim's lock and the shim adopts it.
- **Device flow.** `verification_uri_complete` is printed when the IdP gives it, with the bare code too.
- **`opencode.json`.** No `apiKey` of the gateway's; `enabled_providers: ["pystino"]` (omitted by
  `--allow-opencode-provider`) so ambient provider keys cannot bypass billing; every model needs
  `limit.context` and `limit.output` or opencode rejects the file (defaults 131072 and 16384). The
  context is the smaller of the gateway's `context_window` and `max_input_tokens`, or the one that is
  set (`contextLimit` in `agent/gateway.go`; the web chat does the same). opencode alone takes both: a
  cap below the window goes in `limit.input`. Only
  chat models are listed.
- **`opencode-tmp/`** is opencode's `TMPDIR` under galopin, emptied at each start: opencode extracts
  native libraries there and never removes them.
- **GitLab** tokens are opaque: the chat and the gateway check them at `/oauth/token/info`, which must
  name the computer application.

## Vibe's ACP surface (pinned 3.2.9)

Checked against the source and a live `vibe-acp`; re-check on a bump.

- Config options: `mode`, `model`, `thinking` (off to max), `max_turns`, `max_tokens`; a set is
  the session's only (3.1.3 saved it for the model), and galopin sets the effort again on a new or
  reopened session. The chosen level is kept in `galopin-session-efforts.json` in Vibe's home. Vibe
  keeps each session's model itself.
- `session/load` and `session/resume` of a session the process already holds ignore `mcpServers`. So
  when galopin drops a replayed transcript (`trimReplays`), its reload offers the same MCP endpoint;
  only a restart of Vibe gets a new one.
- Vibe's home is galopin's, so `config.toml` names the user's skill folders in `skill_paths`:
  `~/.agents/skills` (first, so it wins a duplicate name), `~/.claude/skills`, and `skills` in the
  user's own `VIBE_HOME` (else `~/.vibe`). A repository's skill folders are not loaded. `galopin
launch` does not write it.
- One process serves many sessions, so there is no per-session key; the session id arrives as
  `x-affinity` on each model call, which attributes cost.
- Subagents are a tool call of kind `think` with `_meta.effect_kind: "subagent"`; a child session
  cannot be loaded.
- Vibe's `ask_user_question` needs `elicitation.form`; galopin offers its own `ask_user` over MCP
  (shared with goose), which waits 270 s, under Vibe's 300 s tool timeout.
- `rewind` and `rewind/preview` extension methods exist; `session/fork` takes a `messageId`. The ids
  are Vibe's own. It no longer echoes a prompt with its id (only to its VS Code extension), so when a
  rollback or fork needs one, galopin sends `session/load` for the open session, which replays the
  history with the ids, and pairs the messages by order and text (`learnEntryIDs`). A message it
  cannot pair for certain is refused. `session.revertPreview` answers the `rewind/preview` paths after
  the same checks as a rollback. A second preview, or a rollback, waits for a running preview.
- Background commands (`tools.process.start`) ask like any command, but nothing over ACP says that one
  is running or has ended: the session shows finished when its turn ends.
- `web_fetch` (since 3.2.3) asks for each site and reads from the computer (`source = "local"`).
- Approvals: `default_approval_policy` in `config.toml` (its own default accepts edits, so galopin
  sets `ask`).
- Advertised since 3.2: HTTP MCP servers, `sessionCapabilities.resume` and `delete`. Not advertised:
  `session/set_model`. `session/delete` closes a live session itself, so galopin sends no
  `session/close` first (the extension method `_session/delete` is the fallback); an id it does not have is
  answered -32603 with `data.details` "Session not found: <id>". Per-session instructions have no field: galopin writes a workspace's
  `AGENTS.md`/`CLAUDE.md` into Vibe's home just before a session opens, then removes it.

## Agent message attachments

`POST /api/v2/code/attachments/<urlencoded key>` (multipart `messageId`, `files`; at most 10 per upload,
30 MB each, `AGENT_ATTACHMENT_MIME_ALLOWLIST`) answers superjson `{files: MessageFile[]}`. The key's device must be
the caller's paired device (404 for another's, 409 while pending, 400 for a bad key). Documents are extracted once at
upload, billed to the caller. `GET` on the same path with `?messageId=` lists them, and `GET .../<key>/<sha256>`
serves bytes as an attachment with a sandbox CSP (the views pass it as `fileBaseUrl`). The server side reads them back
with `findAttachments` / `readAttachment`, and `promptAttachments` sends them inline to the machine (documents as
markdown, a withheld file as a notice). Revoking or removing a device deletes everything under `code:<deviceId>:`
(`deleteCodeDeviceAttachments`); deletion matches `metadata.conversation`, and a prefix must end at `:`.

## Files an agent shows (ADR 0150)

The tool and the `presented` field of its tool part are in `agent/PROTOCOL.md` ("Presented files"). The copy is
`server/transfer/agentArtifacts.ts` over `copyFromMachine` (routes under `/api/v2/code/artifacts`; see
[File storage](file-storage.md)). The card is `AgentPresentedCard` over the chat's `ArtifactCard` /
`FileArtifactCard`; the session's Artifacts view is `CodeArtifacts`, whose rows are the files the loaded
transcript shows plus those known only from their copy (`keptOnlyFiles`); the panel is the chat's `ArtifactPanel` fed by `presentedArtifacts.ts`; `presentedFile.ts` derives
the kind from the extension and `pageBundle.ts` inlines a page's files. A record without `view` or with an older
`kind` still opens by extension.

## Cloud environments API

Every call is keyed by the signed-in user; another user's environment id is a 404.

| Call                                            | Does                                                           |
| ----------------------------------------------- | -------------------------------------------------------------- |
| `GET /api/v2/code/cloud/availability`           | enabled or why not, manager and `runsc` health, limit and used |
| `GET`, `POST /api/v2/code/cloud`                | list; create (409 `limit`)                                     |
| `GET`, `PATCH`, `DELETE /api/v2/code/cloud/:id` | status; rename; delete with its volume and pairing             |
| `POST /api/v2/code/cloud/:id/stop`, `.../start` | stop (volume kept), start                                      |
| `PUT /api/v2/admin/cloud-environments`          | the administrator's off switch                                 |

Stop and delete answer 409 `environment_busy` while the environment is being created.
