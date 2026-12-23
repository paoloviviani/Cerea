# A chat's files and their ids

The public API (ADR 0169 section 11) names every file of a chat and every version of it by an id.
Nothing was migrated: the ids are computed from what is stored, or are a stored row's own id.
Code: `src/lib/server/files/fileIds.ts` (the ids, pure) and `conversationFiles.ts` (the lookups).
Over HTTP: `GET /api/v3/conversations/{id}/files`, `/files/{fileId}` and
`/files/{fileId}/versions/{versionId}/content` (`files/serveVersion.ts`: ranges, `ETag` from
`contentKey`, an attachment; `?thumb=` for images). Moving chat files into the file registry (ADR 0152 step 3) is a separate
job.

## What a "file" is today

- A **file** is one name in one chat. Its versions are the attachments of that name (on any
  message) and the stored results of that name (`codeExecutionOutputs` rows).
- The name is compared **byte for byte**: `A.txt` and `a.txt` are two files, and so are the two
  Unicode forms of `é`. Nothing is normalised.
- **Numbers** run across the whole chat (`execution/fileVersions.ts`). An attachment's is set at
  upload (`MessageFile.version`, absent means 1); a row's when it is made. Rows from before numbers
  were stored are numbered by `numberedRows`; the listing works the same numbers out without
  writing them, so until something writes them an expiry can renumber such rows. Ids do not move.
- **The same name attached twice** is two versions of one file. The same file sent again (an edited
  and resent message) is another entry with the same number and hash; identical copies in one
  message are separate entries too.
- A **paste** has no name of its own, so it is one file by its content, not by a name. It goes by
  its mount name (`pasted-1.txt`), which is what a result made from it is saved under. The sandbox
  counts pastes per branch, so two branches can each have a `pasted-1.txt`: two files. A result
  belongs to the paste that the name stood for on the branch that made it; one with no recorded
  message belongs to every paste of that name.
- The model may also call a second upload `x (2).pdf` (its mount name). A result saved under that
  name is a file of its own; the upload stays a version of `x.pdf`.
- A **renamed result** (`derivedFromName`, for example a conversion) is another file; `basedOn`
  names the version it came from, with `versionId: null` once that is no longer listed.
- **Branches.** A message tree can hold several answers. A version counts on a branch when its
  message is on it; a row with no recorded message counts on every branch.
- The **current** version is what the name resolves to for the assistant's tools: the row that
  last became current (`latestAt ?? createdAt`), unless an attachment was sent after it. A side
  version (`sideVersion`) is stored just before the newest, so it is not current until it is
  restored, or until it is the only result left. A restore moves `latestAt`, which all branches
  share (see `markCurrentVersion`). An attachment whose bytes were first sent under another name
  is current only when nothing was produced.
- **Expired or deleted rows** are gone with their bytes; numbers are not reused for the rows that
  stay. Attachments stay as long as their message.
- Not files: MCP App pages (`tool: "mcp_app"`), an editor's working copy (`liveDocuments`), and
  text artifacts (versions read from the messages).

## The ids

| Id                          | Made from                                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------------------- |
| `file_…`                    | chat id, file name                                                                              |
| `file_…` of a paste         | chat id, stored hash                                                                            |
| `fver_…` of a stored result | the row's `_id`                                                                                 |
| `fver_…` of an attachment   | chat id, message id, attached name, stored hash, which one among identical ones of that message |

Computed ids are 192 bits of SHA-256. They are not secrets and grant nothing: every function takes
a conversation whose owner the caller has checked, and finds nothing outside it.

Ids are opaque: a client compares and sends them, and reads nothing into them.

They do not change when messages or versions are added, other versions expire, an earlier paste
is deleted, the chat is renamed or moved into or out of a project, accounts are merged, or the
server restarts (specs in `conversationFiles.spec.ts` and `fileIds.spec.ts`). Where they cannot
hold:

- A version whose row expired or was pruned, or whose message was deleted, is not found. A file
  with none left is not found either. Making it again under the same name brings the same file id
  back.
- A turn that returns to the bytes of an earlier version deletes its own row: that id is then not
  found.

A paste's **name** is not fixed: it is the mount name on the branch asked about, and without a
leaf the one on the branch of its first message. It can differ between branches that carry the
same text after different pastes, and deleting an earlier paste renumbers it.

An id read **with a leaf** is asked for again with the same leaf. One case needs it: a result with
no recorded message, named like a paste (`pasted-1.txt`), in a chat where one branch has that paste
and another has not. On the branch without the paste the result is a file of its own; the list of
the whole chat has it only as a version of the paste.

## For the endpoints

- **A version id does not name fixed bytes** while a turn runs: a turn rewrites its own version,
  keeping its id. The endpoint that saves over a version must require the version id **and** its
  `contentKey`. Downloads use `contentKey` as the ETag.
- `contentKey` changes when the content changes. It is **not a checksum**: text is hashed after
  decoding, so two files that differ only in a byte order mark share it. `size` is that of the
  bytes served.
- **Saving bytes equal to an existing version** of the file returns that version: the store keeps
  one row per name and content.
- ADR 0152 step 3 stores today's computed `file_…` id on the registry row, so clients keep the
  ids they hold. Renaming a file waits for that: until then the name makes the id.
- `version` is a display label and **not unique**: a paste's versions, or two sendings of one
  file, can share a number.

## Using it

- `listConversationFiles(conversation, {leafId?})`: with a leaf, that branch only and its current
  version; without (or with an unknown leaf, or a chat with no tree), everything, with one current
  version per file. It reads the messages' files and the rows in two parallel queries (joined they
  could pass MongoDB's 16 MB), then the attachments' entries in the blob store. Every message
  stores all its ancestors, so those are read only for a leaf, and for the few messages that
  decide which paste is which.
- `findConversationFile`, `findFileVersion`, `lockStateFor`: take the same `leafId`, so "current"
  is that branch's; null for anything not in this chat (or branch).
- `openVersionBytes`: through `openFile` / `openDeliverable`; `withheld` when a privacy rule refused
  the same bytes anywhere in the chat, `unavailable` when they are gone. `{range: {start, end?}}`
  (`end` inclusive) opens a slice; `size` stays the whole file's, and a start past the end is
  `bad_range`.
- `author`: `user` (attached, or saved in an editor), `assistant` (written by an answer), `tool`
  (brought in by a tool, or a run's file with no answer recorded). A code block the user ran
  themselves is not recorded on the row, so it reads as `tool`.
- A shared copy of a chat, whose bytes belong to the original, lists what its messages name and
  answers `unavailable`.

A privacy-withheld file answers `file_withheld`. The owner's download of it stays a web-page
action: its rule rests on headers only a browser vouches for, so no app token is offered it.

## Is the assistant working on a file?

`lockStateFor` answers from what exists: `holds_file` (the Office editor's turn lock,
`documents/live/turnLock.ts`), `reply_running` (a reply is being generated), `idle`, and whether
the Office editor has the file open. It cannot answer more exactly:

- Which file a running reply is writing is recorded only when an editor was open (the lock).
- A reply parked on a question, an approval or a wait has no running generation and reads `idle`,
  although it may write when it goes on.
- The text editor's lock (`artifactEdits/lockTarget.ts`) is about text artifacts, not files.

A "new version" endpoint that must refuse with `file_locked` needs the turn to record the files it
touches.

## File references in connector arguments (ADR 0113)

`textGeneration/mcp/fileReferences.ts`. An argument object with a `$file` key is replaced by the file's
content on the server, after approval, just before the call. `/mnt/data` picks the file by the same rule
as the sandbox staging (`attachmentIsMounted`), so the two cannot disagree. 8 MB a file, 16 MB a call.
The card, stored message and logs keep the reference; the result carries one line per reference with
size and sha256 that is not sent to the connector. A whole-string JSON `{"$file":…}` is refused. A
reference is **not redacted** by decision (the bytes are the user's file, going where they chose);
withhold rules do apply. A call cut off by the output limit tells the model to use a reference.
