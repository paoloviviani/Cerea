# File storage: the blob-store seam

Every stored file (attachments and their extracted text, `execute_code`
deliverables, knowledge uploads, project documents, Office previews) goes
through `BlobStore` (`src/lib/server/blobs/`, reached as
`collections.blobStore`). **Never open a `GridFSBucket`, touch `files.files` /
`files.chunks` / `codeOutputs.*`, or build an S3 client outside that
directory**: `blobs/seam.spec.ts` fails the build if you do (only
`scripts/blobs-migrate.mjs` and the e2e seeders under `tests/` are exempt).

- Two buckets: `files` and `codeOutputs`. Ids are `ObjectId`s (the
  `gridFsId` field of `codeExecutionOutputs` keeps its old name and names a blob).
- Backends: `GridFsBlobStore` (default; its index rows are GridFS's own
  `<bucket>.files` documents, so existing data needs no migration) and
  `S3BlobStore` (`CHAT_BLOB_STORE=s3`; bytes at `<prefix><bucket>/<id>`, one row
  per blob in the `blobs` collection with the same field names as GridFS rows:
  `filename`, `length`, `uploadDate`, `metadata`).
- **Queries are Mongo filters over those rows** (`find`, `findOne`, `iterate`,
  `count`, `distinct`, `update`), never the backend's own metadata search, so a
  filter means the same on both. Put what you will query under `metadata.*`.
- Write order on S3: object first, then the row. Delete: object first, then
  the row, so a failed delete leaves the row for a retry or a sweep.
  `deleteMany` counts a blob already gone as deleted; `delete` of a missing one
  throws `BlobNotFoundError`.
- Settings are env-only (`CHAT_BLOB_STORE`, `CHAT_S3_*`; parsed and validated in
  `blobs/config.ts`) and the boot self-check (`selfCheck`, called from
  `Database.initDatabase`) refuses to start on a bad one.
- Specs: use `blobs/testing.ts` (`putBlob`, `findBlobs`, `countBlobs`,
  `removeBlobs`, `setUploadDate`) instead of reaching into collections. The
  contract suite runs on both backends (`TEST_S3_ENDPOINT` enables the S3
  half); run any server spec on S3 with `CHAT_BLOB_STORE=s3` and `CHAT_S3_*`
  (the server setup passes them through). CI does both against RustFS. A local RustFS:

  ```sh
  docker run -d --name rustfs -p 127.0.0.1:19000:9000 \
    -e RUSTFS_ACCESS_KEY=testkey -e RUSTFS_SECRET_KEY=testsecret12345 \
    --tmpfs /data:uid=10001,gid=10001 rustfs/rustfs:1.0.4
  TEST_S3_ENDPOINT=http://127.0.0.1:19000 TEST_S3_ACCESS_KEY=testkey TEST_S3_SECRET_KEY=testsecret12345 \
    npx vitest run --project=server src/lib/server/blobs
  ```

- S3 objects with no index row (a crash between the PUT and the row insert) are
  swept daily by `sweepOrphanObjects`, called from `sweepOrphanAttachments`
  (older than an hour, prefix listing: the credentials need `s3:ListBucket`).
  `deleteMany` falls back to per-object deletes if the store rejects
  `DeleteObjects`. Not built: pre-signed direct downloads (files are streamed
  through the app).
- The migration tool never copies while `CHAT_BLOB_STORE=s3` (a file deleted
  since the switch would come back): see the procedure in `docs/storage.md`.
- `docs/storage.md` is the operator page, including the migration procedure.

## Content-addressed blobs, the file registry and the transfer endpoint (ADR 0152, step 1)

New code that keeps a file for a user and moves it to or from an agent machine uses these three
parts, not a new chunk protocol. Nothing existing was moved onto them yet (later steps).

- **Blobs by sha256** (`blobs/contentAddressed.ts`): `putContentBlob(store, owner, stream)` hashes
  while it streams (Cerea never trusts a client's digest; `expectSha256` is only a check) and names
  the blob `<owner>-<sha256>` in the `files` bucket, with `metadata.cas = {owner, sha256}`. A unique
  partial index (`blobs/casIndex.ts`: bucket, `metadata.cas.owner`, `metadata.cas.sha256`) makes
  two uploads of the same bytes converge: the loser's duplicate-key error deletes its copy and
  returns the winner's blob. Dedup is per owner, never across users. A row still being written has
  no `metadata.cas` (it carries `metadata.pending`), so it is outside the index and is swept after
  an hour. Not `metadata.owner`: `bucket:knowledgeBlobs` already merges and erases by that field.
- **The registry** (`transfer/fileRegistry.ts`, collection `fileRegistry`, type `RegisteredFile`):
  one row per owner, scope (`agentSession` + `deviceId` + `sessionId`) and path, with `provenance`
  and `versions[]` of `{sha256, size, mime, author, turn?, at, revision?}` (oldest first, at most
  20). Versions name blobs by owner and digest. `registerVersion` (same digest as the latest is not
  a new version), `deleteFile`, `deleteVersions` (release blobs nobody names), `listScopeFiles`,
  `findFile`. Registered in `userKeyedCollections.ts` with `transferTickets` and `transferChunks`.
  `sweepTransfer` (called from the knowledge orphan sweep) is the mark-and-sweep: blobs no
  registry row names (after a grace hour), stale pending rows, expired tickets and their chunks.
- **Tickets and the endpoint** (`transfer/tickets.ts`, `stagingStore.ts`, `tusServer.ts`,
  `download.ts`, routes `api/v2/transfer/files/[[id]]` and `api/v2/transfer/blob`): mint with
  `mintUploadTicket` / `mintDownloadTicket` (server side only; no HTTP minting yet), pass the
  secret to the machine, and read the outcome from Cerea's own record (`copyFromMachine` and
  `copyToMachine` in `transfer/agentFiles.ts` do the whole round trip over `MachineLink.filesPush`
  and `filesPull`). The routes are answered before the login wall (`transfer/hook.ts`): the
  `X-Transfer-Ticket` header is the only credential. Wire details: `agent/PROTOCOL.md` §9.7.
  Uploads are tus (`@tus/server`, MIT) over a staging store: chunks in `transferChunks`, state on the
  ticket row, copied into the blob store when the last byte arrives. Replicas can share it; the
  stored offset is the guard, tus's lock is in-process.

### Rules added after review, and what agent artifacts build on

- **A dedupe races a release or sweep.** A dedupe sets `metadata.cas.touchedAt` on the blob it
  kept. Release (`releaseDigests`) and the sweep skip a blob touched within the grace hour, and
  delete conditionally (`deleteContentBlobIfIdle`: one atomic update that takes the blob out of the
  owner+digest index if it is not touched since the cutoff, then the delete). A dedupe that finds
  the blob claimed stores its own bytes. A claim whose delete never ran (`metadata.casDeleting`) is
  swept after the grace hour.
- **Merge** moves blobs first, then rows, so a row never names a digest its owner lacks.
- **Resume.** A used-up download ticket still serves `Range` requests that start past zero until it
  expires (still bound to its machine); a whole read is refused. The HEAD of a finished upload
  answers 200 with `Upload-Offset` = size; a second creation for the ticket answers 409 with the
  upload's `Location`. galopin does not follow redirects, refuses a `Location` outside Cerea's
  origin, and bounds the 409 → HEAD → continue loop by its retry count.
- **Type of a file.** The `filetype` tus metadata is ignored. `mime` on a version is derived by
  Cerea from the path's extension (an allowlist) and, for images and PDF, the first bytes
  (`transfer/mime.ts`); anything else is `application/octet-stream`. **The registry's `mime` is not
  trusted for rendering:** it is a label. Whatever shows a registered file sandboxes it itself.
- **Endpoint headers.** Downloads carry `Content-Disposition: attachment` and
  `Content-Security-Policy: sandbox`; the tus server's CORS allows only `PUBLIC_ORIGIN`'s origin,
  never `*`. A device's tickets are deleted when it is unpaired, removed or revoked
  (`revokeDeviceTickets`). The kept files go with them on unpair or removal (`onDeviceRemoved`),
  not on revoke: a revoked machine only loses its tickets at once, and its files go with the
  daily sweep. `StagingStore.write`
  needs `upload.status` `"open"`.
- **Copies are gated.** `copyToMachine` needs `codeFileWriteEnabled()` and the machine's
  `fileTransfer` capability before a ticket is minted; `copyFromMachine` needs the capability.

For agent artifacts (the registry API a caller may rely on):

- `FileVersion.files?: {relPath, sha256, size}[]`: a manifest (a page: at most 64 files, 16 MiB in
  all with the main file, plain relative paths; `validateManifest`, enforced by `registerVersion`).
  Manifest digests count as references everywhere a version's `sha256` does (release, sweep, merge,
  the `versions.files.sha256` index). Two versions with the same main file and different manifests
  are different versions.
- `FileVersion.revision` / `shownRevision` / `callId` / `callIds`: per-version provenance (the
  machine's revision when read, the revision the agent showed, the `show_user` call that made it).
  `callIds` is every show the version stands for (bounded to 50, `utils/agentCopy.ts`): a show of
  the same bytes as the latest version adds its call to it instead of a version, and a version that
  replaces one of its turn keeps the replaced one's. Cards and `existingCopy` match on `callIds`.
- `scopeUsage(userId, scope)` → `{copies, bytes}`; `reserveScopeUsage(userId, scope, want, limits)`
  (one conditional update, so concurrent copies cannot both pass a cap) and `releaseScopeUsage` when
  the copy fails. A cumulative counter (collection `fileScopeUsage`): deleting a copy does not hand
  the budget back. The caller's policy (200 copies / 250 MiB per session) is the `limits` it passes.
- `deleteScope(userId, scope)` and `deleteDeviceScopes(userId, deviceId)` (index
  `{userId, "scope.deviceId"}`): rows, blobs, counters and the sweep's clock. Machine unpair /
  removal call `onDeviceRemoved` (`transfer/deviceRemoval.ts`).
- `copyToMachine` registers nothing. A caller that wants a user version after it registers one with
  `registerVersion` (author `"user"`) and `answer.entry.revision` as the version's `revision`.
  `CopyToMachineInput.blob` writes bytes the owner's blob store holds that no version names yet
  (instead of `fileId`), so a write that conflicts leaves nothing in the registry.

### User edits written back (ADR 0150 item 4)

`saveAgentEdit` (`transfer/agentArtifacts.ts`, route `POST /api/v2/code/artifacts/[id]/edit`) is
the one caller of `copyToMachine` for an agent copy. What a change must keep:

- **Order.** Owner and file (`getFile`; scope `agentSession`: else `not_found`), the version the
  browser named (`not_found`), then kind (`agentEditKindOf`: `.md`/`.markdown` and `.csv`, by path,
  never by the agent's `as`; a machine-provenance row; else `unsupported`), `isSecretPath`
  (`secret`), the version must be the **newest** (`conflict`) and carry a `revision`
  (`unsupported`), then the **encoding**: the base's blob is read (at most the 2 MiB text cap) and
  strictly decoded as UTF-8 (`unsupported` if it is not: Latin-1 and the like are never rewritten),
  and the edit is **written the way the base is** (`applyTextShape`: its byte order mark, its CRLF
  or LF endings, its final newline or none), then the text cap on those bytes (`too_large`),
  unchanged bytes (no write: an edit that only differs in shape is "unchanged"), the gates
  (`codeFileWriteEnabled()` and the machine's `fileTransfer`/`fileWrite` capabilities: `disabled`;
  not connected is `offline`, nothing queued), then the scope's caps (`reserveScopeUsage`: `cap`,
  handed back on any failure), the blob, `copyToMachine` with `ifRevision` = the edited version's
  `revision`, and only then `registerVersion`.
- **Edit is shown before the caps are known.** The panel offers Edit for any newest copy the
  gates allow; whether the session can keep one more copy is only known at the save, which is
  refused with `cap` ("This session cannot keep more copies"). That is deliberate: the caps are the
  server's, and a refused save keeps the user's draft.
- **The base is the editing session's, not the newest copy's.** The browser takes the digest of the
  version it opens the editor or grid on, and sends it with every save of that session (after a save,
  the digest that save answered). A copy that arrives while the user types makes the base no longer
  the newest, and the save is a `conflict`: it must never be re-based on the newest copy at save
  time, which would overwrite what arrived. The panel also keeps the editor open when that happens.
- **Same session, same version, same budget.** A save that replaces the session's earlier `user`
  version hands back that version's copy and bytes (`releaseScopeUsage`), so one editing session
  costs one copy however many times it saves.
- **Saved on the computer, not recorded.** If `registerVersion` throws after the computer took the
  write, the route answers 500 `not_recorded` (with the computer's `revision`), logs
  `agent_edit_registered_failed` with that revision and hands the reservation back. The file on the
  computer is the edit and the registry does not know it: the panel says so and offers the current
  file. The blob stays for the sweep.
- **Table files must round-trip.** The grid writes one way (`serializeCsv`), so the browser offers
  Edit on a `.csv` only when `csvRoundTrips(text)` holds (the text, gridded and written again, is the
  text, modulo CRLF and the last newline). Semicolon or tab files, ragged rows and padded cells are
  read-only, with a note. On save the server puts the base's line ending and last newline back.
  A copy that is not valid UTF-8 is not offered either (the browser marks it `lossy`).
- **Audit.** As the explorer's saves: `files.write` (outcome `ok`, or the refusal's reason, with the
  size) and `files.write.refused` when a gate is closed. Never the content.
- **Nothing is dropped silently.** An agent editor or grid with unsaved changes is never written
  behind the user's back, and is never discarded without asking (`code.files.edit.leave_confirm`, the
  explorer's text): in-app navigation (`beforeNavigate`), showing another artifact or view, closing
  the pane (`sidePane.artifactEditGuard`), and "Show current file". A reload or a closed tab gets the
  browser's own question. The pane's auto-open for a new shown file does not switch away from it.
- **The route** repeats the explorer's three gates (deployment switch, `policy.files`, and
  `fileSaveBlock`: galopin's capability and the machine's `fileWrite` policy) before it asks.
  Workspace, device, session and path come from the registry row, never the request.
- **A conflict is never overwritten.** `OpError("conflict")` is answered 409 with the revision now
  on disk; nothing is registered, nothing is kept. The browser offers to read the current file.
- **The user version.** `author: "user"`, `turn: "edit:<editing session>"`, `revision` = the
  machine's answer (`entry.revision`), registered with `replaceSameTurn`, so one editing session is
  one version (as in the chat) and the next save of it is guarded by the revision the last one
  answered. A user version never replaces the agent's (the authors differ), so a share link pinned
  to an agent version stays; a link on the user's own version follows its replacement
  (`repointAgentShares`). Nothing else about step 2b changes.
- **Not done yet: Office files.** The chat's Office editor and converter are keyed by
  conversation (`euroOffice/tokens.ts` scopes, the live document and its turn lock,
  `callback.ts` writing into the conversation's own stores), and the Document Server's callback
  has no channel back to the browser for a `conflict`. Un-keying them needs a source abstraction
  (conversation file or registry copy) under `euroOffice/store.ts`, `tokens.ts` and the callback,
  and a status route for the conflict; see ADR 0150 item 4.

## Agent artifacts (ADR 0150 item 3), the first user

`transfer/agentArtifacts.ts` is the policy over the engine; the routes are under
`src/routes/api/v2/code/artifacts/`. Rules a change must keep:

- **The browser is trusted for names only.** `POST /api/v2/code/artifacts` takes the session,
  workspace, path and `show_user` call; `copyVerifiedShow` confirms on the machine
  (`session.get`, then `session.sync` and a few `session.history` pages, bounded) that the call is a
  completed `show_user` of that session and workspace that showed that path, and takes the kind,
  `shownRevision` and `turn` from that tool part. A show it cannot find is refused (404). A copy
  already made for the call needs no machine. A secret file is copied only when it is the file the user
  opens, never as part of a page.
- **When.** `copyShownFile` runs when the user first opens a shown file's card or panel (the
  browser's `PresentedFilesStore.openCopy`), never at show time. It is the user's own session that
  asks; no ticket is minted to a browser. `files.push` is still the only way bytes arrive.
- **What and how big.** `utils/agentCopy.ts` (shared with the browser): binary classes from the
  path (Office and PDF 30 MiB, images 8 MiB), text kinds 2 MiB by the shown kind; anything else is
  not copied. The cap is the ticket's `maxBytes`, so the machine refuses a larger file before a
  byte is sent (`too_large`). Per session 200 copies and 250 MiB (`reserveScopeUsage` before the
  push, handed back down to what was stored, and wholly on a failure or an identical-bytes show).
- **A page** is its source plus the files the page loaded, as the version's `files` manifest: the
  browser lists the paths its bundler read (`pageBundle`'s discovery), the server drops what is not
  a plain relative path inside the page's folder or is a secret path (`isSecretPath`), and pushes
  each (`pushFromMachine`: blobs, no registry row) before registering the page once. The inlined
  document is never stored; the preview is bundled from the copy when opened.
- **One version per turn.** `registerVersion({replaceSameTurn})` replaces the latest version when
  it has the same `turn` and author. `turn` is the machine's id of the assistant message.
- **Serving.** `GET /api/v2/code/artifacts/[id]/[sha256]` (`?file=` for a manifest file) is
  owner-only, always `attachment`, CSP `sandbox`, `nosniff`, typed `application/octet-stream`: the
  registry's `mime` is a label, never a licence to render. Previews fetch the bytes and render in
  the chat's own sandboxed views.
- **Deleting.** The session deleted or archived through Cerea (`DELETE v1/agents/:id`,
  `POST v1/agents/:id/archive`) calls `deleteScope`: galopin's `session.archive` runs the same
  handler as `session.delete`, so an archived session is gone from the computer too. A removed or
  unpaired machine calls `onDeviceRemoved`; erasure is `userKeyedCollections`. The sweep
  (`agentSessionSweep.ts`, part of the daily orphan sweep) covers every scope that holds copies
  (`listAgentScopes` reads the registry's scopes, not the usage counters). A scope whose machine
  row is gone or revoked is deleted at once (`deleteDeviceScopes`). A session missing from an
  online machine's complete `session.list` is marked (`agentScopeMissing`, its own small
  collection, cleared when it is listed again), and after 7 days asks `session.get`: only
  `not_found` deletes, so a session a cut listing left out is kept. An offline machine or a failed
  listing changes nothing.
- **Share links** (ADR 0150 item 3; `sharing/agentSource.ts`, `sharing/agentShares.ts`). One
  sharing system: `sharedArtifacts` gains `agent: {fileId}` and a snapshot of `kind: "agent"`
  (type, title, mime, size, `sha256`, version number), and `conversationId` becomes optional. The
  row references one registry version by digest and keeps no bytes. `POST /api/v2/shares` with
  `kind: "agent"` goes through `createAgentShare`: `sharingEnabled()`, then `ownedAgentVersion`
  (owner, scope kind `agentSession`, version exists), then `shareableType` (the type must be one
  `copyClassOf` allows for the path: a file kind for Office, PDF and images, a text kind else).
  The same 200-link limit, one live link per file and audiences as the chat's; no new setting.
  - **View time fails closed, and checks access first.** The routes call `findActiveShare`, then
    `accessFor` (audience and host: it needs only the row), then `viewableOf(row, { content,
bundle })`, which for an agent row is `materializeAgentShare`: it looks the version up again
    under the link's owner and returns a chat-shaped `text` or `file` snapshot, or null (the same
    404 as any dead link). Nothing is read for a visitor who may not see the link, and the wrapper
    page of a page that runs reads no content (only `/doc` and `/file` do; `/file` serves the file
    as kept, not the bundle). It is null too when `CODE_AGENTS_ENABLED` is off, or when the
    gateway's last answer for the owner refused `code_agents` (`codeAgentsAllowedForOwner`; a
    visitor has no owner session to ask with, so an owner not heard from lately is not known to be
    refused). The kind comes from the path (`shareableType`), never from the caller. Text over
    `MAX_SHARED_TEXT_BYTES` is not served, and a link is deleted rather than moved onto it.
  - **Bundled once, in a worker, stored.** `bundlePage` (injectable `parse`: linkedom on the
    server, so one bundler serves browser and server) parses untrusted markup synchronously, so it
    never runs on a view. `storeAgentBundle` runs it in a `worker_thread` (`bundleInWorker.ts`,
    script built by the `?nodeWorkerSource` plugin of `vite.config.ts`) with a 5 s hard limit,
    refusing input over 2 MiB or nested over 256 deep before parsing, and stores the result as the
    owner's content-addressed blob; its digest is `agent.bundleSha256` on the share row. It is made
    at create, on **Update to latest version** and when a same-turn replacement repoints the link;
    a failure or timeout stores nothing and the raw page is served (sandboxed all the same).
    `isReferenced` (`transfer/blobRefs.ts`) counts `bundleSha256`, so the sweep keeps it, and the
    blob is released when the link is deleted (`deleteAgentShares`), revoked, or moved to another
    bundle. A link that Mongo's TTL removes leaves its blob to the next `sweepTransfer`.
  - **Clean-up in the delete paths.** `deleteAgentShares` runs in `deleteVersions` (the versions
    named), `deleteFile`, `deleteRows` (so `deleteScope` and `deleteDeviceScopes`), the entry folded
    away by `mergeFileRegistry`, `eraseFileRegistry`, and `registerVersion` for versions dropped to
    keep 20 (and the target's own versions the merge's trim drops). A version replaced in its own turn
    hands its links to the new one (`repointAgentShares`), as `repointShares` does for the chat.
    `createAgentShare` re-checks the version after inserting the row and deletes the link if a
    delete path ran in between. "Delete older versions" (`/api/v2/code/artifacts/[id]/prune`)
    spares versions with an active link, as the chat does; only the automatic trim removes links. The row is removed, not only hidden, so no dead link is
    listed. Erasure and the person-key merge of `sharedArtifacts` are unchanged (`ownerId`).
  - **Download** is the viewer's: a page downloads as the file as kept, Markdown, tables and
    source as their text, Office, PDF and images as the registry blob under the safe-type list.
