# Approvals and the event stream (`/api/v3`)

How an app learns what is happening and answers what waits for its user (ADR 0169, sections 8 and
13). The shapes are in the OpenAPI file.

## Approvals and questions

`GET /api/v3/approvals` lists everything that waits for the user: tool approvals, the assistant's
questions, connectors' forms and links, and browser approvals.
`server/api/v3/approvals.ts` reads the rows the chat's cards are drawn from.

An app must never show less than the web does before the user allows something, so the words come
from the functions the cards use, in the user's language: `utils/approvalText.ts`,
`utils/approvalSummary.ts` and `utils/elicitationUrl.ts`. A new line on a card goes into one of
those, or into both the card and `approvalView`. Show `title`, `askedBy`, `notes`, `facts`,
`risks`, `message`, `argumentsText`, `url` and `picture`, and offer only the `actions` listed.

For the assistant's own `question`, `title` is the question (the first, when there are several) and
`fields` hold each one with its options. `message` is sent only when it says something more, such as
the line above several questions.

Left out: asks past their time, those the reviewer is still deciding, those of a deleted message,
and tool approvals of a reply that has ended.

`POST /api/v3/conversations/{id}/approvals/{approvalId}` answers with an action's `action` and
`content`, through the same `submitElicitationAnswer` as the web.

| Code                | When                                                   |
| ------------------- | ------------------------------------------------------ |
| `already_answered`  | answered before, here or on another device             |
| `no_longer_waiting` | its time passed, or the reply it belonged to has ended |
| `not_found`         | no such ask in a conversation of this user             |
| `invalid_request`   | the content does not fit the fields                    |

A reply that stopped to wait (a question, a connector's durable call) is carried on by the server
once an app or the web page has answered; either only watches the events. Sending the same answer again answers 200
and queues the reply again, so a client whose first try was cut off just repeats it. The answer is
marked on its row (`serverResume`), which is also how a restart finds one that was never queued.

An approval is judged by whoever answered it: the call and the rest of the reply run as that
session, an app's sign-in or a web one (`answeredBy` on the ask's row for the web). One denied by
timeout stays the asker's. Agent tools and schedules take that session's time of sign-in: for a web
session, the time stored with the answer, so it holds after signing out. With the session gone and
no stored time they are refused. The newest session speaks only for a resume nobody had to answer.
`withTurnSignIn` (`code/stepUp.ts`) holds the whole resumed turn to this, and the rows it parks or
asks carry it (`heldToSignIn`, `authTime`).

Stop closes every ask of the turn that was not applied yet, answered or not.

The server carries a reply on (`rebuildIdentity` in `generation/parkedSweeper.ts`) with:

- for an app's sign-in, the background grant it was allowed over, never a web token. A sign-in that
  has ended, or a grant that was withdrawn or replaced, fails the reply.
- for the web, the newest web token while it lasts, else the grant. A user with no live web session
  who stopped background access is asked to sign in again.

Without a grant the reply fails and asks the user to sign in again; while the identity provider does
not answer, the resume waits, about ten minutes at most.

An answer whose resume was never queued is queued by `backfillApprovalResumes`, at startup and by
the approval sweeper once the answer is a minute old.

## Events

`GET /api/v3/events` is one `text/event-stream` per user: ids and states, never text. Read the
details with the other endpoints.

| Event              | Data                                                                                                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot`         | first on every connection: `replies`, `approvals`, `tasks` now open, `waiting` (the chats with messages waiting), and, for a sign-in from the last 7 days, `agents` and `agentApprovals` |
| `reply`            | `conversationId`, `messageId`, `state`                                                                                                                                                   |
| `approval`         | `id`, `conversationId`, `state` (`open`, `closed`)                                                                                                                                       |
| `task`             | `id`, `conversationId`, `state`                                                                                                                                                          |
| `schedule_run`     | `scheduleId`, `status`, `at`; only for a sign-in from the last 7 days                                                                                                                    |
| `conversation`     | `conversationId`, `change`: created, renamed, moved, archived, unarchived, deleted                                                                                                       |
| `connector`        | `connectorId`, `change`: created, changed, deleted                                                                                                                                       |
| `waiting_messages` | `conversationId`, `messages`: what waits there now, each `id` and `state`; an empty list once none does ([public-api-send.md](public-api-send.md#messages-sent-while-a-reply-runs))      |
| `computer`         | `computerId`: added, confirmed, changed, removed, online or offline                                                                                                                      |
| `agent`            | `computerId`, `agentId` (the top session), `state`: running, waiting_approval, error, idle, gone                                                                                         |
| `agent_approval`   | `id`, `computerId`, `agentId` (the session that asks), `state` (`open`, `closed`)                                                                                                        |
| `reauth_required`  | `code`: the sign-in grew older than 7 days during the stream                                                                                                                             |

An agent session reads `running` while its turn, a subagent or a background command works. An
`agent` event is also sent when its command counts change, with the state unchanged.

There is no history: after a reconnect, the new snapshot replaces what the client held. Nothing is
replayed, so no marker is needed: every event after the `snapshot` is new. Connectors, computers and
conversations are not in the snapshot; list them again. Ignore kinds and states you do not know. The
server closes the stream after 8 to 10 minutes.

After 15 seconds without an event the server sends a `: heartbeat` comment (within 16 seconds). A
client may take 45 seconds without a byte for a dead connection.

### How it stays right

All streams of one user in one process share one reader (`UserFeed` in `server/api/v3/events.ts`),
as long as the user record names the same owner keys:
it reads the records, compares them with what it last saw ([event-bus.md](event-bus.md)) and hands
the differences to every stream. A new stream waits for a read and starts with a snapshot of it.
Doorbells (`liveChannelsFor`, and `chats:{owner}` for the conversation list) only make the reader
look sooner, at most once a second. Without them, and across server processes when Valkey is down,
the safety poll `pollInterval("liveFeed")` finds the same changes: every 10 seconds, or every 2 when
the bus is down. A reply or task that was active and is no longer in the answer is read by its id,
because its end can carry an older `updatedAt` than the last look.

The reader is made by whichever stream came first and may outlive its token or its app sign-in, so
no source asks the gateway: a refusal of that old token would be taken as the user's. `computer`
is therefore not filtered by the user's rights. A doorbell for connectors or computers alone reads
only that list, so a connection that flaps does not have everything else read at each ring.

The conversation list is all of a user's conversations, so it is read only on its doorbell, after a
reply ended, and otherwise every 60 seconds (15 with the bus down). The index
`{ userId, sessionId, archivedAt, title, projectId, _id }` covers the read: keep its projection to
`_id`, `title`, `archivedAt` and `projectId`, or every document is fetched again. `moved` is a
change of project, into one, out of one or between two. The doorbell (`chats:{owner}`) is rung
under the key the caller or the row carries, so a reader listens under all of the user's keys; a
new write of a title, a project or an archived date rings it (`ringChats`, `ringChatsOfRow`).

`connector` covers the connectors the user sees, except those on computers: the row, their own
sign-in (when it was last made) or key, their switch, and the administrator's mode and apps
setting: one switched off is not there. A declined or failed sign-in changes nothing, so it sends
no event. Like the conversation list it is read on its doorbell
(`connectors:{owner}`, rung by `mcp/manage.ts`, the switch and a stored sign-in) and otherwise
every 60 seconds, which is how an administrator's change arrives. It is not in the snapshot: after
a reconnect, list the connectors again.

The web follows this stream too (`src/lib/stores/eventFeed.svelte.ts`, see
[code-panel.md](code-panel.md)); it takes 20 seconds without a byte for a dead connection.

For `conversation`, `stores/chatFollow.ts` keeps the sidebar's date list, its project folders and
the All chats page in step. A deleted or archived chat is taken out without a read; anything else
reads the top of the list again (at most 100 rows) and, when a project is touched, the folders.
Rows paged in below what is read are kept as they are: the event names only the chat and the kind of
change, so a rename or a move of a chat below the 100th row shows on the next load (deleted and
archived ones are taken out at any depth). A reset (the stream may have missed something) reads the
same top of the list, so rows below the 100th keep their old state, deleted and archived ones
included, until the list is opened again. On the Archived tab, sorted by archiving, the read
replaces the list. A failed read is tried again three times, further apart each time; a
new event or reconnection tries sooner, without using one of the three, and after the third what was
to be read waits for the next one. When the app
comes back and reads everything, that read stands in for this one. At most one round a second, none while the page is hidden and none while a
row is being renamed; a `snapshot` counts as one round. A deleted chat open in the window keeps its
page. As for everything the web hears here, a page served over HTTP/1.1 opens no stream and sees
these changes on its next load.

A new kind of thing is one more source: a field of the snapshot and an event kind, added without
changing the others.

### Agent sessions

Only for a sign-in from the last 7 days, as the agent endpoints need: the snapshot of an older one
has no `agents` and no `agentApprovals`, and when a sign-in grows old during a stream,
`reauth_required` is sent once and agent events stop (as schedule runs do); the stream stays open.
No right is looked at, as for `computer`: these are ids of the user's own computers.

They are not records. `server/code/agentFeed.ts` holds in memory, for each confirmed computer on
the link that runs agents, the sessions that are not idle and the asks not yet answered. It is
filled with `session.list` and `permissions.pending` when the computer connects (nothing waits for
that) and kept by the events of every session, which also ring `agents:{owner}`. What arrived while
the computer was being asked is applied again to its answer.

- An `agent` event is also sent with an unchanged state, so a client compares with what it holds
  before telling its user anything. That happens when a session or sub-agent is new or renamed (the
  computer's `session` event, or a create, fork or rename made here, since an ACP engine sends
  none) and when a session is deleted (`gone`) or its folder archived, idle ones included (at most
  200 of a folder are named). The titles and folders are kept for that, in memory, up to 1000 a
  computer.
- A computer may have one folder twice, so archiving does not by itself say that a session is gone.
  Its sessions are said again at once with the state they had (idle ones as `idle`), so that
  clients read the folder again, and the computer is asked for its sessions. `gone` follows for
  those a whole list lacks. While the computer cannot give one, they stay as they were and it is
  asked again; no `gone` is guessed.
- A removed session that is heard of again in a create, fork, rename or `session` event is not
  taken at its word, as that may be the late answer about a deleted one: the computer is asked, and
  it is announced if listed. Adding a folder also asks for the sessions.
- A computer drops events when its buffer is full, so one that holds anything is asked again about
  every 3 minutes, with jitter. That includes one for which only `push/watch.ts` holds something (a
  held end, work waited for), which is handed each whole list asked for ([push-notifications.md](push-notifications.md)).
- A question that failed, or a list that was not whole (`complete: false`), is asked again alone:
  after 5 seconds, 30, then every 2 minutes for as long as it fails. A galopin too old for a
  question (`unsupported`) is not asked it again.
- 8 computers are asked at a time; those that had to wait start within a second of getting a place,
  so a server restart does not ask everything at once.
- A failed turn is an `error` event followed by `status: idle`: the root shows `error` until it is
  busy again. An error first heard of from a list is old and is not reported.
- A deleted session or an archived folder sends no event, so the functions that do them
  (`deleteCodeSession`, `archiveWorkspace`, and the handoff that removes a fork it could not
  finish) tell the table.
- A link that drops, for any reason, takes everything of the computer with it. Nothing is held back:
  apps know an ask by `computerId`, `agentId` and `id`, and do not notify twice for one.
- At most 1000 sessions and asks are held for one user. At the limit a new ask takes the place of a
  failed turn's row; anything else is left out, which is logged once.

Agents are reported as they are now, not every step between two looks. An ask the reviewer is
deciding, or has allowed, is left out, as in `GET /agents/approvals`; `id` and `agentId` are those
of that list. As with everything about a link, this is right only in the process that holds it.

## Streams of every kind

`server/api/v3/streams.ts` is for any long-lived response under `/api/v3`:

- `takeStreamSlot(locals)` allows 24 streams per user and 8 per app sign-in in one process, and
  answers `rate_limited` beyond that. Call the returned function when the stream closes. With
  `background` (the web's `?background=true` on an agent's stream) it counts against 10 places of
  its own, so that what a tab follows out of sight never refuses what is on screen. The web holds
  two such streams a tab, and none in a hidden one.
- `onAccessEnded(locals, close)` closes an app's stream when its sign-in is removed or lapses
  (`onAppSignInEnded`), or, checked every 30 seconds, when its background grant is lost.
