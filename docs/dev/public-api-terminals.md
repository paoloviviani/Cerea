# The terminal's WebSocket

How an app uses a terminal on one of the user's computers. The calls that list, open, rename and
close terminals are in the OpenAPI file; this page is the socket. The JSON messages are the zod
schemas in `src/lib/api/v3/terminalSocket.ts`, and `terminalSocket.spec.ts` checks every example
here against them.

## Connecting

1. `POST /api/v3/terminals/ticket` with `{ "computerId": "…", "terminalId": "…" }` answers
   `{ "ticket": "…", "expiresAt": "…" }`. A ticket works once, for 30 seconds, for that terminal
   and that sign-in. Get a new one before every connection, reconnections included.
2. Open `wss://<server>/api/v3/terminals/connect?ticket=<ticket>` (with `&from=<offset>` to resume,
   below). Send no `Origin` header. If your WebSocket library adds one, it must be the server's own
   address, or the connection is refused.

The connection needs a sign-in from the last 7 days, the right to coding agents and a computer that
allows terminals. A refused connection is an HTTP answer with a plain sentence and no
`problem+json`: 401 for a ticket that is missing, used or expired, 429 when too many terminals are
open (below), 503 when the server could not check the connection, 403 for everything else.

An app may type as soon as the connection is open: input sent before the computer has answered is
held, up to 64 KiB in all (newer input beyond that is dropped), and reaches the shell in order. It
is lost if the computer goes offline or the terminal turns out to have ended.

## Limits

A user may hold 32 terminal connections, the web interface's included. Of those, one app sign-in
may hold 16, and all the user's app sign-ins together 24, so the web interface always has room. A
connection may be to one terminal or to many. They are counted apart from the streams of
[public-api-feed.md](public-api-feed.md), per server process. A connection over the limit is
answered 429 with `Retry-After`; its ticket is used up. A computer limits how many terminals it
runs.

The web interface's older address, `/api/v2/code/terminal`, speaks the same but asks for an
`Origin` always. The web interface connects to the new address, and tries the older one when no
connection to the new one has opened, for a reverse proxy that does not pass it yet. That fallback
goes when the older address does.

## Binary frames: the terminal's bytes

Everything the shell prints and everything typed travels as binary messages:

| Bytes | Content                                                                          |
| ----- | -------------------------------------------------------------------------------- |
| 1     | kind: `1` output (server to app), `2` input, `3` acknowledgement (app to server) |
| 1     | `L`, the length of the channel id, 1 to 32                                       |
| `L`   | channel id, ASCII `A-Z a-z 0-9 _ -`. The server sends `b`; send `b`              |
| 8     | offset, unsigned, big-endian                                                     |
| rest  | payload                                                                          |

- **Output.** The payload is raw terminal bytes (not necessarily whole UTF-8 characters or escape
  sequences). The offset is where its first byte stands in everything this terminal has printed
  since it started, so the next offset to expect is `offset + payload length`. An app that falls
  so far behind that the computer no longer holds what comes next gets a higher offset than that:
  write on from there.
- **Input.** The payload is what to type, at most 16 KiB; a longer one is dropped. The offset is 0.
- **Acknowledgement.** The offset is how far you have handled the output (excluding that byte), and
  the payload is empty. Send one for about every 64 KiB handled. **Without them output stops** after
  256 KiB and the shell waits.

A message longer than 64 KiB closes the connection (code 1009).

Example, the input `ls` followed by a new line, on channel `b`:

```hex
02 01 62 00 00 00 00 00 00 00 00 6c 73 0a
```

## JSON messages

Text messages are JSON objects with a kind in `t`. Ignore a kind you do not know.

App to server, the size of your view. Send it after connecting and at every change. `claim: true`
takes the size over from another viewer of the same terminal; without it the request only counts
while nobody has claimed the size.

```json client
{ "t": "resize", "cols": 120, "rows": 40, "claim": true }
```

Server to app:

- `reset`: clear your screen and its modes, write `prelude` (base64 of the bytes that restore the
  modes in use, such as the alternate screen), then carry on with the output frames that follow.

```json server
{ "t": "reset", "prelude": "G1s/MTA0OWg=" }
```

- `exit`: the shell has ended, or the terminal no longer exists (`code` 0). Nothing more will come;
  close the connection.

```json server
{ "t": "exit", "code": 0 }
```

- `machine-offline` and `machine-online`: the computer lost or regained its link. The connection
  stays open and picks the terminal up again by itself; input sent meanwhile is lost.

```json server
{ "t": "machine-offline" }
```

```json server
{ "t": "machine-online" }
```

If the computer is already offline when you connect, you hear nothing until `machine-online`.

## Resuming

Keep the offset after the last output you handled. After a lost connection, get a new ticket and
connect with `&from=<that offset>`:

- If the computer still holds the output from there, it arrives from that byte, with no `reset`.
- If it no longer does, you get `reset` first, then what it still holds.

A gap in the offsets, on a connection or after resuming, means output you never saw, which may have
changed the screen's modes: what you show can be wrong until the program redraws. Connecting
without `from` gives a clean state.

Without `from` you get `reset` and then all it holds, which is how to open a terminal for the first
time. A restart of galopin ends its terminals: you get `exit`.

## Closing

| Code | Reason                            | Meaning                                                                                                                      |
| ---- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 4408 | `reconnect`                       | The connection has had its 30 minutes: get a new ticket and connect again with `from`.                                       |
| 4403 | `reauth_required`                 | The sign-in is older than 7 days: sign the user in again.                                                                    |
| 4403 | `logged out, revoked or unpaired` | The sign-in was removed, or the right to agents, the background access or the computer is gone. Check with `GET /api/v3/me`. |
| 1009 |                                   | A message was too long.                                                                                                      |
| 1006 |                                   | The connection was lost, or the app was not reading what it was sent: resume.                                                |

Every connection of an app ends with 4408 30 minutes after it opens; the web interface's do not.
Asking for the next ticket checks the sign-in and the right to agents again.

How long an open connection can last after a loss:

- **Sign-in removed:** closed within seconds.
- **Background access, computer, or the 7 days:** closed within a minute.
- **Right to coding agents:** closed within a minute once the server has heard it from the gateway,
  which it does when the user makes any request. Otherwise the connection ends at its 30 minutes and
  no new ticket is given: at most about 32 minutes after the right was removed, or 36 when the
  gateway could not be reached in between.

The server pings every 20 seconds and drops a connection that has not answered for 60; WebSocket
libraries answer by themselves. The limit is checked at each ping, so a silent connection is dropped
within about 80 seconds, and it keeps its place under the limits until then. It also drops one with more than 1 MiB waiting to be read, and
passes on no acknowledgement past what it has sent. Closing the socket leaves the shell running:
`DELETE /api/v3/terminals` ends it.
