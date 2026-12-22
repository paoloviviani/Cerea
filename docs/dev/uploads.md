# Upload first, refer later (`/api/v3/uploads`)

A user's files go up before the message that carries them (ADR 0169 section 11), over tus 1.0 with
the `creation`, `termination` and `expiration` extensions. There is no `OPTIONS` discovery and no
`creation-with-upload`. Code: `src/lib/server/uploads/`, `src/routes/api/v3/uploads/`.

## The exchange

tus is not JSON, so the OpenAPI file can only name the headers and say that bodies are bytes. The
entries are `raw` ones: `apiRoute` still checks the caller, and the handler reads the rest.

| Request                | Sends                                                                   | Answers                                                  |
| ---------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| `POST /api/v3/uploads` | `Upload-Length`, `Upload-Metadata` (`filename`, `filetype`), no body    | 201, `Location`                                          |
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

## Rules

- Each call finds the row by id **and owner**; another user's id is a 404.
- Size: the same limits as a send (30 MB, audio 25 MB), by the declared type at creation and by the
  bytes' real type when the last one arrives. What no send would take is refused then, and its
  bytes are dropped.
- Per user, over uploads no message has taken: 50 uploads and 300 MB (`too_many_uploads`).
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
4. returns `release()`, to call when the send fails. It gives back only what that call claimed. A
   failure inside `takeUploads` releases by itself.

A claim is refreshed while the work runs; one left by a process that died can be taken over after
two minutes, by the same message only.
