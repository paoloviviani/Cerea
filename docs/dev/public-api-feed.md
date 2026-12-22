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
once an app has answered; the app only watches the events.

## Events

`GET /api/v3/events` is one `text/event-stream` per user: ids and states, never text. Read the
details with the other endpoints.

| Event          | Data                                                                        |
| -------------- | --------------------------------------------------------------------------- |
| `snapshot`     | first on every connection: `replies`, `approvals`, `tasks` now open         |
| `reply`        | `conversationId`, `messageId`, `state`                                      |
| `approval`     | `id`, `conversationId`, `state` (`open`, `closed`)                          |
| `task`         | `id`, `conversationId`, `state`                                             |
| `schedule_run` | `scheduleId`, `status`, `at`; only for a sign-in from the last 7 days       |
| `conversation` | `conversationId`, `change`: created, renamed, archived, unarchived, deleted |

There is no history: after a reconnect, the new snapshot replaces what the client held. Ignore
kinds and states you do not know. The server closes the stream after 10 minutes.

### How it stays right

Every source in `server/api/v3/events.ts` reads its own records and compares them with what the
stream already sent ([event-bus.md](event-bus.md)). Doorbells (`liveChannelsFor`, and
`chats:{owner}` for the conversation list) only make it look sooner, at most once a second. Without
them, and across server processes when Valkey is down, the safety poll `pollInterval("liveFeed")`
finds the same changes: every 10 seconds, or every 2 when the bus is down. The conversation list is
read whole, so without a doorbell or an ended reply it is read every 60 seconds (15 with the bus
down).

A new kind of thing, agent sessions next, is one more source: a field of the snapshot and an event
kind, added without changing the others.

## Streams of every kind

`server/api/v3/streams.ts` is for any long-lived response under `/api/v3`:

- `takeStreamSlot(locals)` allows 24 streams per user and 8 per app sign-in in one process, and
  answers `rate_limited` beyond that. Call the returned function when the stream closes.
- `onAccessEnded(locals, close)` closes an app's stream when its sign-in is removed or lapses
  (`onAppSignInEnded`), or, checked every 30 seconds, when its background grant is lost.
