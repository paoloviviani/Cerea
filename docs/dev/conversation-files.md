# A chat's files and their ids

The public API (ADR 0169 section 11) names every file of a chat and every version of it by an id.
Nothing was migrated: the ids are computed from what is stored, or are a stored row's own id.
Code: `src/lib/server/files/fileIds.ts` (the ids, pure) and `conversationFiles.ts` (the lookups).
Not exposed over HTTP. Moving chat files into the file registry (ADR 0152 step 3) is a separate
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
- A **paste** has no name of its own: it goes by its mount name (`pasted-1.txt`), which is what a
  result made from it is saved under.
- The model may also call a second upload `x (2).pdf` (its mount name). A result saved under that
  name is a file of its own; the upload stays a version of `x.pdf`.
- A **renamed result** (`derivedFromName`, for example a conversion) is another file; `basedOn`
  names the version it came from, with `versionId: null` once that is no longer listed.
- **Branches.** A message tree can hold several answers. A version counts on a branch when its
  message is on it; a row with no recorded message counts on every branch.
- The **current** version is what the name resolves to: the row that last became current, unless an
  attachment was sent after it. A side version (`sideVersion`) is listed and never current. A
  restore moves `latestAt`, which all branches share (see `markCurrentVersion`).
- **Expired or deleted rows** are gone with their bytes; numbers are not reused for the rows that
  stay. Attachments stay as long as their message.
- Not files: MCP App pages (`tool: "mcp_app"`), an editor's working copy (`liveDocuments`), and
  text artifacts (versions read from the messages).

## The ids

| Id                          | Made from                                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------------------- |
| `file_…`                    | chat id, file name                                                                              |
| `fver_…` of a stored result | the row's `_id`                                                                                 |
| `fver_…` of an attachment   | chat id, message id, attached name, stored hash, which one among identical ones of that message |

Computed ids are 192 bits of SHA-256. They are not secrets and grant nothing: every function takes
a conversation whose owner the caller has checked, and finds nothing outside it.

They do not change when messages or versions are added, other versions expire, the chat is renamed
or moved into or out of a project, accounts are merged, or the server restarts (specs in
`conversationFiles.spec.ts` and `fileIds.spec.ts`). Where they cannot hold:

- A stored version keeps its id while an assistant turn rewrites it (one version per turn), so its
  bytes and `sha256` change under it until the answer ends. A client compares `sha256`. A turn that
  returns to the bytes of an earlier version deletes its own row: that id is then not found.
- A version whose row expired or was pruned, or whose message was deleted, is not found. A file
  with none left is not found either. Making it again under the same name brings the same file id
  back.
- Pastes are numbered in message order, so deleting a message with an earlier paste renames the
  later ones: their file ids change (version ids do not).

## Using it

- `listConversationFiles(conversation, {leafId?})`: with a leaf, that branch only and its current
  version; without (or with an unknown leaf, or a chat with no tree), everything, with one current
  version per file. Two queries: the messages' files joined with the rows, and the attachments'
  entries in the blob store.
- `findConversationFile`, `findFileVersion`: null for anything not in this chat.
- `openVersionBytes`: through `openFile` / `openDeliverable`; `withheld` when a privacy rule refused
  the same bytes anywhere in the chat, `unavailable` when they are gone. A stored result has no
  byte ranges yet (`openDeliverable` takes none).
- `author`: `user` (attached, or saved in an editor), `assistant` (written by an answer), `tool`
  (brought in by a tool, or a run's file with no answer recorded). A code block the user ran
  themselves is not recorded on the row, so it reads as `tool`.
- A shared copy of a chat, whose bytes belong to the original, lists what its messages name and
  answers `unavailable`.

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
