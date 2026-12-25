# Upload first, refer later (`/api/v3/uploads`)

A user's files go up before the message that carries them (ADR 0169 section 11), over tus 1.0 with
the `creation`, `termination` and `expiration` extensions. There is no `OPTIONS` discovery and no
`creation-with-upload`. Code: `src/lib/server/uploads/`, `src/routes/api/v3/uploads/`.

## The exchange

tus is not JSON, so the OpenAPI file can only name the headers and say that bodies are bytes. The
entries are `raw` ones: `apiRoute` still checks the caller, and the handler reads the rest.

| Request                | Sends                                                                   | Answers                                                  |
| ---------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| `POST /api/v3/uploads` | `Upload-Length`, `Upload-Metadata` (`filename`, `filetype`, `purpose`)  | 201, `Location`                                          |
| `HEAD …/{id}`          |                                                                         | 200, `Upload-Offset`, `Upload-Length`, `Upload-Metadata` |
| `PATCH …/{id}`         | `Upload-Offset`, `Content-Type: application/offset+octet-stream`, bytes | 204, `Upload-Offset`                                     |
| `GET …/{id}`           |                                                                         | the state, as JSON                                       |
| `DELETE …/{id}`        |                                                                         | 204                                                      |

Every request but the `GET` carries `Tus-Resumable: 1.0.0`, else 412. That header also keeps
another site from writing with a web session: it needs a preflight, which is never granted. Errors
are problem documents. One `PATCH` may carry the whole file (the 15 MB body limit is lifted).

## Storage

The transfer engine of ADR 0152 ([file-storage.md](file-storage.md), last section): the state is a
`transferTickets` row with a `userUpload` part (its ticket secret is thrown away, so the machine
endpoint cannot reach it), the bytes are staged in `transferChunks` and end as the owner's content
blob. A finished upload is a reference on that blob (`transfer/blobRefs.ts`) until the row expires
after a day; the TTL index and `sweepTransfer` then remove row and bytes. So it works on GridFS and
S3 alike.

## Failures

- A chunk stored while the offset update failed would be refused for good by the unique index. The
  next write that meets it moves the offset past it and answers 409, so `HEAD` gives the client the
  repaired offset.
- When the last byte is in, only a wrong digest, more bytes than announced or a gap fail the upload.
  Anything else (the blob store, the database) leaves it open with its chunks, and the next `HEAD`,
  `GET` or take tries again. The machine endpoint does the same on `HEAD`. One request checks a
  user's upload at a time, and keeps its mark fresh while it works, for ten minutes at most: a
  store call that hangs can then be taken over. Every request that finalizes a refused upload
  answers the same refusal (`upload.failure`).
- A `PATCH` answers 400 only when the request body broke. A tus client gives up on a 400, so a
  failure of storage or database is 503 `unavailable` with `Retry-After`.

## Rules

- A write from another `Origin` is refused, and so is a `HEAD`.
- Creates of one user run one at a time in a process. A create stores its row, then counts, and
  removes the row if that is over a limit. So the limits hold across processes without a lock; two
  processes at the very edge may both refuse.
- `DELETE` answers 409 for an upload a message used, is being sent with or waits with.

- Each call finds the row by id **and owner**; another user's id is a 404.
- Size: the same limits as a send (30 MB, audio 25 MB), by the declared type at creation and by the
  bytes' real type when the last one arrives. What no send would take is refused then, and its
  bytes are dropped.
- `purpose` is given at creation: `message` (the default), `code_output`, a file a code run
  made, or `recording`, audio or video to transcribe. A run output may be of any type (an unknown
  one is typed by its name) and keeps every size limit; only a code run's answer takes it. A
  recording is up to 25 MB, video included, refused at creation when larger; only the transcription
  tool takes it. A send refuses both.
- Per user, over uploads no message has confirmed: 50 uploads and 300 MB (`too_many_uploads`), for
  apps together. The web interface's uploads (the session cookie's: no app sign-in) are counted apart,
  500 and 300 MB.
- A web upload expires an hour after it was made or last took bytes; an app's after a day. When a
  web upload is over the limit, the user's web uploads that took no bytes for five minutes are
  removed first, oldest first; never one being sent or checked.
  The web names the files of one message with a `batch` in `Upload-Metadata` (letters, digits, `_`
  and `-`, up to 64): bytes for one of them count for all that no message has taken, so a small file
  is not idle while a large one of the same message is still going up.
- The web removes what it had not sent with a message when its page is closed or reloaded.
- Removing an app sign-in (also by revocation, a merge or erasure) **removes** what that sign-in
  uploaded and no message took: a removed app leaves nothing waiting to be sent. Renewing a sign-in
  keeps its id, and its uploads.

## Using one in a message

`takeUploads(userId, ids, conversation, { messageId, locals })` (`userUploads.ts`), for the send
route. The caller has checked the chat's owner. It

1. claims each upload for that message id in one conditional update, so one upload serves one
   message;
2. turns them into `MessageFile`s with the function the old send uses
   (`files/messageAttachments.ts`): extraction, page images, the user's reader, privacy rules;
3. records each result on its row, so the same call again answers the same files without reading
   them again;
4. returns `confirm()` and `release()`.

The caller's duty, within two minutes of `takeUploads` returning:

- **`confirm()`** as soon as the message is stored. It makes the uploads used for good
  (`claim.sentAt`). Without it they become free again, although a message has their files.
- **`release()`** when the send fails. A repeat shares the claim, so the upload is free only once
  every call that got it has given it back: a failed repeat of a sent message does not free its
  uploads, nor does a failed first call free what a repeat is using. A failure inside
  `takeUploads` releases by itself.
- On a **repeat** of a message already stored, take and confirm again: the first call may have died
  in between.

While `takeUploads` works it refreshes the claim. A claim that is unconfirmed and has not been
refreshed for two minutes, or has no holders, was left by a process that died: taking, `DELETE`,
the sign-in's end and the limits treat the upload as free.

## A code run's files

`takeUploadBytes(userId, ids, conversationId, claimKey, maxBytes, purposes)` claims finished uploads
of those purposes and gives their
bytes, with no extraction and no attachment: what an app's answer to a code run uses
(`api/v3/codeRuns.ts`). Each file is read when the caller asks for it, one at a time, and identical
answers in one process wait for the first instead of reading again. The same `confirm()` and `release()` duty applies; a repeat of an answer
already recorded calls `confirmUploads`.
