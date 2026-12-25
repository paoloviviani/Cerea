# An agent session's transcript and its stream (`/api/v3/agents`)

Every route takes `computerId` and `agentId`, needs a sign-in from the last 7 days, and answers
`not_found` for what is not the user's own.

| Route                             | What                                                 |
| --------------------------------- | ---------------------------------------------------- |
| `GET /agents/events`              | Follow the session (server-sent events)              |
| `GET /agents/messages`            | A page of the transcript: the newest, or `before`    |
| `GET /agents/subagents`           | The sessions this one started                        |
| `GET /agents/tool-updates`        | One tool call of a message, nothing cut              |
| `GET /agents/attachments/content` | A file the user sent (`files[].fileId`)              |
| `GET /agents/images`              | A picture a tool made (the `url` in the tool result) |

## What is like a chat, and what is not

Messages, parts, updates and part events are a chat reply's ([public-api-stream.md](public-api-stream.md)):
text and thinking are separate parts, artifacts too, and no mark in the text needs parsing. So one
renderer draws both. The differences:

- A message is one of the engine's. A turn is often several assistant messages: draw consecutive
  ones as one answer if you like.
- A session is a list, not a tree: `children` is empty and there is no `parentId`.
- There is no `status` on a message. Whether the turn runs is the `state` event; a failed message
  has a `turnState` update and its last part `complete: false`.
- Every part event carries the `messageId` it changes.
- An approval or a question is an update of type `approval`: its `id` and `state`
  (`checking`, `open`, `closed`). What it asks, and the answer, are in `/agents/approvals`, under
  the same `id`. Read that list again when an `approval` event arrives. One whose `agentId` is not
  the session's is a sub-agent's, and may come without a `messageId`: show it last.
- A user message has `messageId`, the one it was sent with. After `computer_did_not_answer`, look
  for it in the messages and in `queued` before sending again.
- `tool` and `backgroundTask` updates carry long values cut short (`truncated`), as a chat's do.
  `/agents/tool-updates?messageId&id` asks the computer for that one with nothing cut. It looks
  at the newest messages and five pages of 100 back, within a size limit. For a message on a page
  you read with `before`, send the same `before`: it looks there first. Else it answers
  `not_found`.
- A picture's `url` in a tool result is `/agents/images`; send the sign-in with it.

## Following a session

```text
open GET /agents/events (Last-Event-ID: lastId, when you have one)
for each event:
  if it has an id: lastId = id          # opaque; keep it as it is
  reset        -> drop all messages, approvals, queued
  message      -> replace the message with this id, else append it
  partReset    -> cut the message's parts to `from`
  partStart    -> set parts[index] to the part, with no text
  partDelta    -> append to the part's text
  partEdit     -> append `edit` to the part's `edits`
  partEnd      -> set the part's `complete` (and its `edits`, when given)
  tool, plan, backgroundTask, compaction, turnState
               -> in message `messageId`, replace the update with the same type, subtype and id
                  (keep its afterPart), else append it
  approval     -> the same by id, in whichever message holds it; else in `messageId`;
                  else keep it beside the messages
  usage, queued, state -> replace what you hold
  subagent     -> read the sub-agent again if it is on screen
  background   -> replace the session's background command counts
  ready        -> show what you hold; after a reset, take hasMore and before
  caughtUp     -> what follows is new: animate, notify
  reauth_required -> sign in again
stream ends or is silent for 15 s -> open again
```

Opening can take most of a minute: the server reads the session from the computer before it
answers. Allow 90 s for the headers, and count the 15 s of silence from them.

Only `reset`, `ready` and the last event made of one of the computer's events have an `id`, so a
connection cut anywhere else resumes from before what it cut. Applying an event twice is harmless
except `partDelta` and `partEdit`, which is why an id is never given in the middle.

A resume sends only what changed, as whole messages, when the server can tell that this gives what
a fresh load would: since your `lastId` only text and thinking were added. After anything else (a
tool call, a prompt, replaced text, a revert), while an approval or question waits (the session's or
a sub-agent's), or after the server restarted, it answers `reset` and the newest messages. A revert
or an undo also sends `reset` to every open stream of the session. Be ready for `reset` at any time:
keep the scroll position by message id.

A stream ends when the computer's link goes, when the computer is no longer yours, and when the
right to coding agents is withdrawn (asked every 30 seconds).

`usage`, `queued` and `state` come on the stream only.

## Pages

`GET /agents/messages` gives the newest 40 messages (`limit` up to 100), oldest first, with
`hasMore` and `before`. The stream's `ready` gives the same pair after a `reset`. Older pages do
not change: keep them when a `reset` brings the newest again, and drop them if the oldest message
of the new ones is not among what you held.

A page is history. It has no waiting asks of sub-agents and no record of approvals that were
answered (a question's answer stays, as a closed one); the stream shows those that happen while
it is open. A task plan stands after the message that last wrote it, where live it stands at the
place it changed. An open approval stands on the newest answer of the time it was put there, so a
loaded one may be on a later message than one followed live: find it by id.

## Older computers

A galopin that cannot page sends the whole transcript (`hasMore: false`), and answers `before`
with `not_supported_by_computer`. One that cannot list sub-agents answers `/agents/subagents` the
same: show none.

## For maintainers

| Where                                              | What                                              |
| -------------------------------------------------- | ------------------------------------------------- |
| `src/lib/api/v3/agentTimeline.ts`                  | Schemas and endpoints                             |
| `src/lib/server/code/timelineBridge.ts`            | Sync, replay-or-reset and live tail, both streams |
| `src/lib/server/api/v3/serialize/agentTimeline.ts` | The bridge's frames to messages and events        |
| `src/lib/code/agentTimeline.ts`                    | The web's reading of them into its own messages   |

The panel's stream and this one are one bridge: a change to when a replay is safe changes both.
The messages take two things the panel's stream does not (`published`): only the text's own order
ends a thinking block, in live frames and in a loaded message alike, and an approval or question
waiting at a resume takes a reset. `agentTimelineFuzz.spec.ts` holds a followed transcript against
a loaded one; raise its `SEEDS` after a change to either.

The web's signed-in session also gets fields under `web` that an app does not: what an approval card
draws (and, on a waiting one, the digest its `accept` names), the request behind a listed approval,
on `ready` that the computer cannot page, and on a page of the newest messages the turn's state.
