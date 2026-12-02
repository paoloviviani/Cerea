# ADR 0133 (draft): browser files cross the link in chunks, and the limit is an operator setting

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0133-browser-file-transfer-chunks.md` by the
  owner, like `adr-0127-browser-upload-from-conversation.md`. **Amends ADR 0127** (the size, the
  request cap and the "about 2.7 MB" consequence) and ADR 0116 §5 (how a download reaches the
  conversation). Changes the browser runtime's wire contract (two tools, two fields) and the
  desktop window channel's per-call caps. Owner decision of 2026-12-01 (backlog C199): "raise, by
  far. like 100MB".

## Context

A file's bytes travelled as base64 inside one message. A download came back inside the `download`
tool's result, an upload went out inside the `act` call. That message crosses two hops (runtime to
the bridge or galopin, then to Cerea), and a JSON tool result is sent twice on the wire (as
`structuredContent` and as a text block). galopin refuses a message over 8 MiB, so a result is held
to `RESULT_LIMIT` (7.5 MB), a download result to `DOWNLOAD_WIRE_BUDGET` (7.4 MB), and a file to
7.4 MB / 8 * 3 = **2,775,000 bytes**, about 2.7 MB, in both directions (`MAX_UPLOAD_BYTES` mirrored
it). Users want to bring a report, a dataset or a scan into a chat, and put one on a form, and those
are often tens of MB.

The cap is a property of the encoding, not of any resource: the link itself takes 160 MiB frames.

## Decision

### Bytes move in chunks, on the channel the runtime already uses

No byte of a file is inside a tool result the model reads, inside the `act` call a step is built
from, or on a new network listener. Two runtime tools move them, one call per chunk, over the same
channel every other call uses (stdio under galopin, the window channel in the desktop app):

- **`file_read {id, offset, length}`** returns up to `FILE_CHUNK_BYTES` (3 MiB) of a file the
  runtime holds, as `{id, offset, base64, eof}`. It answers as a **single text block**: a JSON
  result is otherwise sent twice, and two copies of a 4 MiB chunk would not fit the link's 8 MiB.
- **`file_write {id, name, size, sha256, offset, data}`** stages one chunk of an upload. Every
  chunk names the file, so the runtime keeps no negotiation: the first (offset 0) opens the staged
  file, each later one must start exactly where the last stopped, and the chunk that reaches `size`
  completes the file **only if the bytes hash to `sha256`**.

`FILE_CHUNK_BYTES` is 3 MiB because 3 MiB as base64 is 4 MiB, which fits every hop (the table
below) with room for the call's own text.

### Downloads

The runtime saves a completed download in its private folder (`cerea-browser-<pid>-*`, 0700) and
hashes it. `download` lists only **metadata**: `{id, name, mime, size, sha256}` (id: 128 random
bits). Cerea (`loop.ts` `doDownload`, then `downloads.ts`) pulls the bytes with `file_read`
(`pullFile` in `fileTransfer.ts`):

1. the listed size is checked against the limit before a byte is asked for or a buffer allocated:
   "not saved: 101 MB is over this deployment's 100 MB limit";
2. one buffer of exactly the listed size is allocated, the chunks are copied into it as they arrive
   and hashed as they arrive;
3. the size and the sha256 must be those listed, or nothing is kept;
4. the buffer is handed to `writeAttachmentBytes`, the attachment path every conversation file takes
   (extraction and privacy rules included), without being copied into a `File` first.

One file is in memory at a time. The runtime deletes a file when its last chunk has been read, when
the task ends (`end_task`, `newClient`), and, as a backstop timer, ten minutes after it was saved.

### Uploads

Cerea resolves the conversation file exactly as before (`resolveConversationFile`, just before the
action: only this conversation's files, a withheld or privacy-blocked file never resolves). The
approval is unchanged: **upload is always commit class, reason `upload`, always asks**, and the
digest binds `name|size|sha256`. **After** the approval, and only then, `pushFile` stages the file
with `file_write` into `<private>/upload-<n>/<name>`, and the `act` call names it by
`attach.fileId`, which is not part of what is approved. Before the page gets the file the runtime
**hashes it again from its disk** and compares with the approved size and sha256, as it hashed the
inline bytes before; a staged file changed on the disk is refused.

### The limit is an operator setting

`CHAT_BROWSER_MAX_FILE_MB`, default **100**, accepted from 1 to 1024 (`settings.ts`, the admin
page's Browser use section, the kit's `.env.example` and `compose.yaml`, the defaults file). A MB is
1024 * 1024 bytes, as everywhere in Cerea. It is enforced:

- in **Cerea**: the loop refuses an upload over it before asking anything and before a byte moves;
  `downloads.ts` refuses a listed download over it before a byte is pulled; `writeAttachmentBytes`
  takes it as the attachment limit in place of 30 MB;
- in the **runtime**, again: Cerea tells it the number with every `act` and `file_write`
  (`maxFileBytes`), and it clamps it to `HARD_MAX_FILE_BYTES` (1 GiB), so a typo, an old setting or
  a hostile caller cannot make the user's disk the limit. The runtime applies it while the browser
  saves (below), when it stages a chunk, and when it lists a file.

A **document or recording over 30 MB is still not kept** whatever the setting: 30 MB is the attachment
limit (`MAX_ATTACHMENT_BYTES`), the same cap chat uploads and the agent store share, and the
browser's file limit does not raise it for those two kinds. It is a size cap, not a measure of what
the document reader or the privacy checks can handle: both run on the stored attachment, so a file
that is not stored is never read or checked. The user is told: "a document of 41 MB is over the
30 MB attachment limit". Text, images and other kinds the attachment store accepts follow the
setting.

### Every hop

| Hop                                            | Limit that applies to a chunk call                                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime tools (`file_read`, `file_write`)      | a chunk is at most 3 MiB raw; `FILE_CHUNK_BYTES` in the contract, both directions; a chunk over it is refused                          |
| Runtime, Streamable HTTP (dev only)            | request body 6 MB (was 1 MB, which an old upload already exceeded)                                                                     |
| galopin link (stdio to Cerea)                  | 8 MiB per MCP message (`mcpconn.MaxMessageBytes`), both ways: a chunk is 4 MiB of base64 plus text; the link's frame limit is 160 MiB  |
| galopin connector allow list                   | `file_read` and `file_write` added to `browserTools` (a computer's `mcp.json` is rewritten by `galopin browser enable`)                |
| Desktop: preload and main (`parsePageMessage`) | 256 KiB per call, except `file_write`: 3 MiB as base64 plus 64 KiB (`MAX_CHUNK_REQUEST_CHARS`). `act` is back to 256 KiB               |
| Desktop: rate                                  | file chunks have their own bucket (120 in 10 s), other calls keep 40 in 10 s; a 100 MB file is about 34 calls                          |
| Desktop: answer to the page                    | 20 MiB (`MAX_RESPONSE_CHARS`); a `file_read` answer is about 4.2 MB                                                                    |
| Cerea window channel (`windowRegistry.ts`)     | message 24 MiB; the 96 MiB-a-minute and 50-messages budgets do **not** count an answer to a `file_read` call this process made (below) |
| Cerea to the model                             | nothing: no chunk is ever in a tool result the model reads                                                                             |

The window channel's byte budget (96 MiB a minute) would have closed the window during a 100 MB
pull (133 MB of base64 in seconds). An answer to a `file_read` call that Cerea issued, matched by
its id to a pending call, is exempt: it is one answer per call, the calls are sequential, and each
is bounded by the chunk size. Every other message, and an answer to any other call, counts as
before, and an answer nobody asked for is an offence.

### Memory

Never a whole file more than once on any hop:

- runtime: files are written to and read from disk in chunks; hashed as a stream (`createReadStream`
  for the re-hash, an incremental hash while staging and saving);
- Cerea, download: one buffer of the listed size; its `ArrayBuffer` goes to the attachment writer
  as it is. The attachment path needs the whole file to classify, extract and hash it (that is
  what it does for every attachment), so the hold of one copy is the floor for it; the blob store
  takes a buffer as a stream;
- Cerea, upload: `findConversationFile` reads the stored file as one buffer (`downloadFile` with
  `raw`, no base64 text of it: that was a second, larger copy) and the chunks are views of it, one
  base64 string at a time.

### The panel connection is local

The desktop runtime reaches the panel over a unix socket on the same machine. Playwright does not
know that unless told (`isLocal: true`); without it a file for an upload is **sent as bytes and
rebuilt by script inside the page's world** (a `DataTransfer`), and refused above 50 MB. That is
what the browser was doing in the desktop app before this ADR (ADR 0127 describes the path route,
and the bridge's `uploadFileOk` was only reached from tests); the smoke's 30 MB upload timed out
on it. The runtime now sets `isLocal` for a unix socket or a loopback endpoint, so a file is named to
the browser by path (`DOM.setFileInputFiles`, which the bridge accepts only for the runtime's own
staged copies) and no script of the runtime's runs in the page.

## Threat model

1. **A malicious page serves a huge or endless download.** The browser saves a download in the
   runtime's folder under its own name and tells nobody until it is whole, so a stream that never
   ends was never heard of (the `download` call waited 15 s and found nothing, while the browser went
   on writing; on loopback 16 GB had been written when it was noticed). Now:
   - the announced size (a HEAD) is checked before anything is fetched, as before;
   - while a download runs the runtime looks at the folder every 50 ms; a file past the limit, or
     past the disk the runtime may hold (four limits for everything waiting to be pulled or sent), or
     that stops growing for 20 s, is **cancelled there and then** (`download.cancel()`), and what was
     written is deleted;
   - in the desktop app, `Browser.cancelDownload` was a no-op; it now stops the Electron item
     (deleting its partial file). Independently, the app cancels any download whose received or
     announced size passes 1 GiB, whatever the runtime asks, so a slow or wedged runtime cannot be
     made the disk's only guard;
   - a test serves an endless stream and checks that the transfer stops, the page's server sees
     the connection closed, nothing is listed and nothing stays on disk.

   The overshoot is bounded by the poll interval times the bandwidth (on loopback with no network in
   the way, hundreds of MiB a second; on a real link a few MB), and all of it is deleted. It is not
   zero.

2. **Disk use on the user's machine.** The folder is 0700, the user's, under the temp directory.
   The caps: the limit per file (clamped to 1 GiB), at most four limits of files held at once,
   at most four uploads staged at once, 20 downloads listed. Files are removed when read to their
   end, at the end of the task, on a new client, ten minutes after they were made, and at the next
   start for a runtime that died (the stale-folder sweep). A staged upload stays until the task ends
   because a form is usually submitted by a later action (ADR 0127).
3. **Partial and damaged transfers.** The runtime verifies size and sha256 of an upload when the last
   chunk arrives and deletes the file on a mismatch; a chunk that is out of order, over the size, or
   not base64 deletes what was staged for that id. Cerea verifies a download's size and sha256 and keeps
   nothing on a mismatch. A transfer that stops half way is removed at the end of the task or after ten
   minutes.
4. **The wrong bytes under an approval.** The approval is for `name|size|sha256` as before, never for
   the id; the runtime hashes the staged file from its disk before it checks the approval and again
   before the page gets it, and refuses an id that names another file's bytes.
5. **A caller that lies about the limit.** The runtime clamps it to 1 GiB. A runtime that is told a
   small limit refuses what exceeds it.
6. **A flood on the window channel.** Chunk calls and their answers are exempt only when they are the
   answer to a call Cerea made; the desktop app counts chunk calls in a bucket of their own so a big file
   does not use up the 40 calls a window may make; any other traffic is budgeted as before.
7. **Attachment limit.** A document or recording over 30 MB (the attachment limit) is refused (above). A file a privacy rule withheld
   stays withheld, and is never uploaded: the resolution rule of ADR 0127 is unchanged.

Not covered: what a site does with a file the user approved sending; a download that is already
whole and within the limit but is the wrong file; the time a 100 MB transfer takes on a slow link
(each chunk call has the usual 60 s).

## Consequences

- The wire contract gains two tools and fields (`id`, `sha256` in a listed file, `attach.fileId`).
  An older runtime lists a download with inline bytes: Cerea still stores those (under the same
  limit), and says a runtime without `file_write` is too old to take a file. A new runtime with an
  older Cerea does not send bytes in a download result any more. The runtime and Cerea ship together,
  like any contract change; the desktop app bundles its runtime.
- galopin: a computer registered before this version has `file_read` and `file_write` missing from the
  connector's allowed tools until `galopin browser enable` is run again (the release notes say so).
- The inline upload form (`attach.base64`, up to 2,775,000 bytes) stays in the runtime for a caller
  that sends it, and the desktop app no longer relays an `act` that large; no Cerea sends it.
- The operator can set the limit from 1 to 1024 MB; a document or recording over the 30 MB
  attachment limit is the one thing the setting cannot raise.
- ADR 0127's statements that the upload limit is about 2.7 MB, that `act` carries the file and that
  the window browser raises the request cap for `act` are superseded by this record.

## Alternatives considered

- **A bigger message.** The link takes 160 MiB, but every hop would then hold 133 MB of base64 at once,
  and a result is sent twice; and a model-visible tool result would carry the bytes.
- **A new listener or a signed URL for the bytes.** A second network door on the user's machine and
  one more thing to authenticate. The channel the runtime already speaks on has the guarantees (a
  bearer, the window's grant key) and needs nothing new.
- **Streaming the whole file over one long call.** MCP has no streaming result, and a long call holds
  the runtime's one queue; chunks keep every call short and each one checkable.
- **Staging the upload before the approval.** The bytes would sit on the user's machine for a file they
  may then refuse to send; staging after costs nothing but the transfer time, and the approval is
  unchanged.
- **Letting the runtime ask the page's server for a size limit**: a page decides what it announces; the
  runtime counts what arrives.
