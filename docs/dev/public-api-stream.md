# Messages and reply streams (`/api/v3`)

Reading a chat and following a reply (ADR 0169, section 7). Sending is not part of this yet.

| Where                                     | What                                             |
| ----------------------------------------- | ------------------------------------------------ |
| `src/lib/api/v3/messages.ts`, `events.ts` | Schemas of messages, parts, updates and events   |
| `src/lib/server/api/v3/serialize/`        | Stored form to published form, and the stream    |
| `src/lib/utils/replyParts.ts`             | The incremental parser of text into typed parts  |
| `src/lib/server/generation/turnTail.ts`   | The log loop, shared with the web's stream route |

## Messages

`GET /api/v3/conversations/{id}/messages` lists the newest first, with `cursor` and `limit`: the
whole tree, or with `leaf` the branch ending there. A message has `parentId` and `children`, so an
app can draw the branches. A cursor whose message was deleted is `invalid_cursor`: start again.

A reply has `parts` (its text, in order), `updates` (what else happened) and `status`. While it is
`running`, `waiting` or `awaiting_input` it also has `eventNumber`: what it holds includes every
event up to that number.

**Parts** are `text`, `reasoning` or `artifact`. No mark in the text needs parsing. An artifact
part with `operation: "update"` has no text; its `edits` come once the block has ended.

**Updates** keep the stored kinds and names (`src/lib/types/MessageUpdate.ts`). Each has an `id`
(what it is about) and `afterPart` (how many parts come before it). Files are named by their stable
ids ([conversation-files.md](conversation-files.md)), never by hash, and no bytes are sent.

Not published: replay data kept for the model (raw arguments, the text before a tool round), the
text a final answer repeats, stored hashes, and the values a redaction hid. The list for a message
is at the top of `serialize/message.ts`.

## The stream

`GET /api/v3/conversations/{id}/messages/{messageId}/events`, server-sent events. Start with
`?after=<eventNumber>`; on reconnect send `Last-Event-ID`, which wins.

| Event            | Data                                             |
| ---------------- | ------------------------------------------------ |
| `partReset`      | `from`: drop the part at this index and after it |
| `partStart`      | `index`, `part` (type, id, artifact fields)      |
| `partDelta`      | `id`, `text` to append                           |
| `partEnd`        | `id`, `complete`, `edits` for an update          |
| an update kind   | the update, named as its `type`                  |
| `end`            | `status`: `done`, `stopped` or `failed`          |
| `events_expired` | read the messages again, then follow from there  |

The first event is always `partReset` with `from: 0`, followed by every part as far as the number
asked for. Parts can also be reset later, when the final answer replaces text already sent. A
connection that closes without `end` or `events_expired` means: reconnect.

### Numbers

The numbers are those of the turn's log. One stored event can become several published events (a
tag can end a part and start the next), and only the last of them carries `id:`. So a number is
only seen once all its events arrived, and a connection cut anywhere resumes exactly: the server
reads the log again up to that number, gives the parts from the start, and goes on with the next
number. Updates are sent once each.

The log is kept for 24 hours. A reply whose first events are gone (it waited longer, then went on)
is read from the stored message, if the client's number is not older than what is stored.

### Padding

Each event's data is brought to a multiple of 128 bytes with a `pad` field, so that sizes do not
show what is in it. Ignore `pad`.

### Limits and closing

A connection lasts at most 5 minutes and sends `: heartbeat` comments while nothing happens. An
app's stream closes when its sign-in ends or its access to the user's account is lost. One user may
hold 24 streams open, one app sign-in 8 (`429 rate_limited`), counted per server process.

### Drafts

Previews of an artifact or a tool call being written (`artifactDraft`, `toolDraft`) have schemas
but are not sent yet. They are not in the log; when kept beside it they are sent without a number.

## A client

```
state: parts = message.parts, updates = message.updates, last = message.eventNumber

connect with ?after=last (on reconnect, Last-Event-ID: last)
on each event:
  partReset   -> parts.length = from
  partStart   -> parts[index] = part, with text ""
  partDelta   -> parts[id].text += text
  partEnd     -> parts[id].complete = complete (and edits)
  end         -> close; the reply is over
  events_expired -> close; read the messages again and start over
  an update   -> replace the one with the same type, subtype and id, keeping its afterPart,
                 else append
  anything else -> ignore
  if the event has an id: last = id
on close without end -> wait a moment, connect again
on 429 -> wait Retry-After
```
