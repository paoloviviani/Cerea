# Messages and reply streams (`/api/v3`)

Reading a chat and following a reply (ADR 0169, section 7). Sending and stopping:
[public-api-send.md](public-api-send.md).

| Where                                     | What                                             |
| ----------------------------------------- | ------------------------------------------------ |
| `src/lib/api/v3/messages.ts`, `events.ts` | Schemas of messages, parts, updates and events   |
| `src/lib/server/api/v3/serialize/`        | Stored form to published form, and the stream    |
| `src/lib/utils/replyParts.ts`             | The incremental parser of text into typed parts  |
| `src/lib/server/generation/turnTail.ts`   | The log loop, shared with the web's stream route |

## Messages

`GET /api/v3/conversations/{id}/messages` lists the newest first, with `cursor` and `limit`: the
whole tree, or with `leaf` the branch ending there. A message has `parentId` and `children`, so an
app can draw the branches. Which replies are being written is read before their content, so a turn
that ends meanwhile is listed as unfinished, with its `eventNumber`: following it gives the rest.
A cursor whose message was deleted is `invalid_cursor`: start again. `all=true` gives every message
in one answer to the web interface's own session, which shows a whole chat and would otherwise have
it read again for each page. An app's request is paged as without it: an answer's size has no bound.

A reply has `parts` (its text, in order), `updates` (what else happened) and `status`. While it is
`running`, `waiting` or `awaiting_input` it also has `eventNumber`: what it holds includes every
event up to that number.

**Parts** are `text`, `reasoning` or `artifact`. No mark in the text needs parsing. An artifact
part with `operation: "update"` has no text; `edits` are its replacements, those completed so far
while the block is still arriving.

A version the user deleted, or that the limit on kept versions removed, has `deleted: true` and no
content. An update made on it could not be applied, so the list of messages gives the whole text
after it as `whole`. Use it where the version before is a deleted one, and `edits` everywhere else:
on another branch the same update can follow a version that is there.

**Updates** keep the stored kinds and names (`src/lib/types/MessageUpdate.ts`). Each is one object:
`type`, `subtype` for `tool`, `elicitation`, `codeExecution` and `reasoning`, `id` (what it is
about), `afterPart` (how many parts come before it), and the rest under the field named as its
`type`:

```json
{
	"type": "tool",
	"subtype": "call",
	"id": "t1",
	"afterPart": 2,
	"tool": { "uuid": "t1", "call": { "name": "search", "parameters": { "q": "x" } } }
}
```

Files are named by their stable ids ([conversation-files.md](conversation-files.md)), never by hash.
A `reasoning` part with `separate: true` is reasoning the model sent beside its text, not in it.
A `compaction` update says that older turns are being summarised, or were.

**For an app's author:** `type`, `subtype`, a part's `type` and every value listed as "known values"
may gain values. Decode them as strings. An update of a kind you do not know has `type`, `id` and
`afterPart`: skip it. A part of a kind you do not know has `text` (maybe empty): show it or skip it.
Ignore fields you do not know.

**Bytes and long values.** No file bytes are sent in the list or on the stream. Where a tool's
output or a screenshot held them (a long base64 value under `blob`, `base64`, or `data` beside a
media type), the entry says `omitted: true` with their `size` and, for a file the chat keeps,
`fileId` and `versionId`; base64 inside a text reads `[binary data left out]`. A browsing screenshot
is not a file of the chat, so it has no id. A call's `parameters` and an approval's
`toolApproval.args` are never emptied that way: what the user approves is only cut.

Long values are cut at about 16,000 characters: a tool's parameters and results, code and its
output, approval arguments and a background result. Of a sub-agent's or a browsing task's steps the
newest are kept. The update's payload then says `truncated: true`, also where base64 or bytes with
no file were left out. `GET /api/v3/conversations/{id}/messages/{messageId}/tool-updates` gives
those updates whole, including what the stream has sent and the message does not hold yet. There
base64 text is as it was, and only bytes that a file of the chat holds are left out, named by id.

A stored value that does not fit is left out, with a log line; it never fails the page.

None of this is published to an app: replay data kept for the model (raw arguments, the text before a tool round), the
text a final answer repeats, stored hashes, and the values a redaction hid. The list for a message
is at the top of `serialize/message.ts`.

**The web interface's own session** also gets a `web` object on a conversation, a message, a file
and an update (`serialize/web.ts`): stored fields the contract does not publish, among them stored
hashes, inline bytes, whole values where the published ones are cut, and the values a redaction hid.
It is not part of the contract and may change with the page. It is given to the session of the
cookie (or a visitor's, where there is no sign-in), which the hook names (`locals.webSession`): an
app's token never gets it, so the limits above are what an app sees. Where `web` holds a tool's
values whole, the cut ones are not sent beside them. A running reply's message also has the stored
previews of calls being written (`web.drafts`). `src/lib/utils/apiReply.ts` reads it back into the shapes the
chat page's components use.

`GET /api/v3/conversations/{id}/messages` without a cursor, and `GET /api/v3/conversations/{id}`,
mark the chat read (`unread`, set by a scheduled run or a background wake). An app that refreshes out
of sight sends `markRead=false` to both.

## The stream

`GET /api/v3/conversations/{id}/messages/{messageId}/events`, server-sent events. Start with
`?after=<eventNumber>`; on reconnect send `Last-Event-ID`, which wins.

| Event            | Data                                             |
| ---------------- | ------------------------------------------------ |
| `partReset`      | `from`: drop the part at this index and after it |
| `partStart`      | `index`, `part` (type, id, artifact fields)      |
| `partDelta`      | `id`, `text` to append                           |
| `partEdit`       | `id`, `edit`: one more replacement of an update  |
| `partEnd`        | `id`, `complete`, `edits` for an update          |
| an update kind   | the update object, the event named as its `type` |
| `draft`          | what is being written now (below), no number     |
| `caughtUp`       | nothing: the replay is over (below), no number   |
| `end`            | `status`: `done`, `stopped` or `failed`          |
| `events_expired` | read the messages again, then follow from there  |

The first event is always `partReset` with `from: 0`, followed by every part as far as the number
asked for. Parts can also be reset later, when the final answer replaces text already sent. A
connection that closes without `end` or `events_expired` means: reconnect.

### The end of the replay

`caughtUp` comes once on each connection, after what had happened when it connected: the rebuilt
parts, the events after the client's number that the log already held, and their parts. What follows
happened since. An app can hold back its animations or notifications until then. It has no `id:`,
so it moves no number, and a connection that ends with `events_expired` has none. Events logged
while the log is still being read count as old. For a reply that was already over when the client
connected, everything is old, and `caughtUp` comes just before `end`: the stored reply can add to
what the log held. Drafts are exempt: the first ones come after it, though they were being written
before.

### Numbers

The numbers are those of the turn's log. One stored event can become several published events (a
tag can end a part and start the next), and only the last of them carries `id:`. So a number is
only seen once all its events arrived, and a connection cut anywhere resumes exactly: the server
reads the log again up to that number, gives the parts from the start, and goes on with the next
number. Updates are sent once each.

While replaying, the server sends the part events of many log events together, so a number can
cover many of them.

The log is kept for 24 hours. A reply whose first events are gone (it waited longer, then went on)
is read from the stored message, if the client's number is not older than what is stored. Where the
run now writing does not record the length of the content it started from, its final answer is not
applied to the text as it arrives: the stored reply is given when the turn ends.

### Sizes

The size of a frame must not show the length of a piece of text. Each event's `data`, drafts
included, is brought to a multiple of 128 bytes of UTF-8 with a `pad` field (`server/ssePad.ts`);
what else a frame holds (the event's name, its number) does not depend on the text. Ignore `pad`.
A model's piece of text can end between the two halves of a surrogate pair (an emoji). The half is
held back until the other arrives, so every `partDelta` is well-formed and joining them loses
nothing. Any half that is alone for good is written as U+FFFD, here and in JSON answers
(`server/wellFormedJson.ts`); cuts of long text use `utils/cutText.ts`, so that they make none.

Padding the text itself with NUL characters would not do: JSON writes each as six bytes.

Nothing may compress the stream, or the sizes would follow the content again: the response says
`Cache-Control: no-cache, no-transform` and `server.js` leaves `text/event-stream` as it is. A
proxy in front must do the same.

### Limits and closing

The limits and the closing are those of every `/api/v3` stream (`server/api/v3/streams.ts`).

A connection lasts at most 5 minutes. It sends a `: heartbeat` comment within 2 seconds of its last
byte, also while what is logged publishes nothing (a long replacement being written), and each time
a look at the log finds nothing new. A client may take 15 seconds without a byte for a dead
connection. An app's stream closes when its sign-in ends or its access to the user's account is lost. One user may
hold 24 streams open, one app sign-in 8 (`429 rate_limited`), counted per server process. The
web's background streams of agent sessions count apart.

### Drafts

A `draft` event previews an artifact (`artifactDraft`) or a tool call (`toolDraft`) still being
written. It has typed fields and no `id:` line, is never replayed, and holds the whole of that item
so far: replace the one with the same `type` and `id`. Drop **all** drafts at any `tool` update
with subtype `call`, and at `end`. A draft's `id` is not the id of the finished item (the part, or
the call), so do not match them up; the next round may use the same draft ids again. A stream that
connects in the middle is given the latest. A very long artifact's draft holds its start and says
`truncated`. A client that reads slowly is sent fewer drafts, each still whole.

They are not in the log. `generation/drafts.ts` keeps the latest per reply and item for a minute:
in Valkey, or in the process where there is none (one replica); the bus only says that it changed
(ADR 0160). Only a stream already allowed to follow the reply reads them. The run calls
`publishDraft` with each draft, `clearDraft(turn)` before it records a tool call, and again when
the turn ends.

Each draft holds all of the text so far, so writing them costs the square of its length:

- They are written only while a stream follows the reply. `followDrafts` sets a key that lasts 15
  seconds, renews it every 5, and rings the run, which then writes what it held back.
- At most one write per item in 250 ms up to 16 KB of text, and past that in proportion (4 s at
  256 KiB). 16 items a reply, 256 KiB of text each.
- A draft says when it was made (`at`, not published), and a stream skips one older than the last
  logged call, which a failed delete can leave behind.
- A stream whose reader is behind (64 KiB queued) is sent no draft until it has caught up, then the
  newest. One with 32 MiB queued is dropped: the client reconnects from its last number.
  `server/sse.ts` does both for every stream.

## Code the app is asked to run

A `codeExecution` update with subtype `request` and no `runner` asks a client that said it can run
Python to run `code`. Answer with `POST /api/v3/conversations/{id}/code-runs/{executionId}`: `ok`,
`stdout`, `stderr`, and where they apply `result`, `error` and `timeout`. Files the run made go up
first ([uploads.md](uploads.md)), created with the purpose `code_output`, and are named in
`uploads`; they are kept as the web keeps a run's files, under the same limits, and under their
base names. Files the run saved that the app does not send (too large to upload, say) go in
`notSent` as `name` and `size`; they are recorded as `uploaded: false`, as the web records a file
it could not save. The uploads of one answer may be 250 MB in all (`file_too_large`), what a chat
keeps of runs' files. The same answer again succeeds; another one is `already_answered`; after the reply stopped
waiting it is `no_longer_waiting`. The web's route and this one share `codeExecution/answer.ts`.

An app that leaves the screen while it runs code says `POST .../code-runs/{executionId}/paused`, and
again when it is back and starts over: the reply then waits longer. Where the server never waits
longer the answer is `not_found`; ignore it.

The web interface answers here too. It has already stored a run's files by hash, so it names them
under `web`, which is ignored from an app. A file a chat code block or an artifact made by itself is
still recorded on the old `code-execution/run-files` route: it names the card that ran the code,
which only the page knows.

**What a reply may ask for** depends on what its client said it can run (`Message.clientAbilities`,
ADR 0169 section 9). Without `python` in the list, only the server sandbox runs code, where the
administrator set it up; otherwise `execute_code` is not offered and the model is told that Python
is not available. A sandbox that fails then ends the call with an error. No list at all (older
replies, headless runs) keeps the deployment's behaviour.

## A client

```
state: parts = message.parts, updates = message.updates, last = message.eventNumber

connect with ?after=last (on reconnect, Last-Event-ID: last)
on each event:
  partReset   -> parts.length = from
  partStart   -> parts[index] = part, with text ""
  partDelta   -> parts[id].text += text
  caughtUp    -> what follows is new
  partEdit    -> append edit to parts[id].edits
  partEnd     -> parts[id].complete = complete (and edits)
  end         -> close; the reply is over
  events_expired -> close; read the messages again and start over
  an update   -> replace the one with the same type, subtype and id, keeping its afterPart,
                 else append
  draft       -> drafts[type, id] = data (show until the finished item arrives)
  anything else -> ignore
  if the event has an id: last = id
on close without end -> wait a moment, connect again
on 429 -> wait Retry-After
```
