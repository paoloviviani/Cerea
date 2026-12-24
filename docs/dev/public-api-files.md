# Files of a chat over `/api/v3`: saving, previews, documents and exports

The ids and the reading are in [conversation-files.md](conversation-files.md). What the contract
cannot say:

## A new version

`POST /conversations/{id}/files/{fileId}/versions` (`server/files/newVersion.ts`). The bytes go up
first ([uploads.md](uploads.md)). Stored by the functions of the editors' saves
(`execution/userVersion.ts`; a PDF through the PDF viewer's `commitPdfSave`, so signed and
encrypted PDFs are refused with `conflict`), so a save never overwrites.

- **Locked** (`file_locked`): a reply is being generated in the chat, or a turn holds the file in
  the Office editor. Nothing records which file a running reply writes, so any running reply locks
  every file of its chat. A reply waiting on a question or approval does not; what it writes later
  is a version of its own, after the app's. Background tasks have no tool that writes files.
- **Newer version meanwhile**: the save is the newest, `supersededVersionId` names the other. The
  same holds when the file changed under the same version id (a reply rewrote its own version): the
  app's `baseContentKey` is then an earlier one of that version.
- **Open in the Office editor**: what the editor holds and no version has is kept as a version
  first, then the working copy follows the app's save and the editor reopens. What is typed there
  afterwards is saved by the editor as a newer version, and both stay.
- **Repeat**: `requestId` is kept on the version row (the last 20 per version), written with the row.
  It lasts as long as the version.
- **The assistant** is told of a version it has not read (`server/files/appEditNews.ts`; a PDF by the
  PDF viewer's note): a small text file is quoted in the turn (less on a small context window),
  other files name the tool that reads them, and a version a privacy rule withheld is only said to
  be there. So is an app saving an earlier version again. A server sandbox stages attachments only:
  once an app has saved a version of one, its name holds the current stored version, whoever wrote it
  (the attachment's caps; if that one is withheld, the newest readable one), and the prompt names no
  extracted text for it. That holds after the app's version has expired or been deleted
  (`appSavedName` on later rows). Any other saved file is not there, and the note does not say code
  reads it. A run that writes the bytes of an earlier version makes that version the current one.
- **Type**: the bytes must be taken, under the file's name, as the same type as the base version.
  Limits are an attachment's. A document is read by the user's document reader, so a privacy rule
  withholds it as it would an upload; bytes already withheld in the chat are refused.
- The version is kept like any saved file: it expires with the deployment's file retention, also
  when the file began as an attachment.
- There is no separate PDF save. `GET /conversation/[id]/pdf-edit` (is this attachment still the
  newest) is `current` in the file list.

## Previews by content

`GET /conversations/{id}/previews/{contentKey}` is the same PDF as a version's `preview`, for a file
known by its content only (the web interface's file cards, which hold no version ids). A run's file
is looked for first, then an attachment.

## Office editor in an app

`POST /conversations/{id}/office-editor` answers what a web view needs: load `apiUrl`, then
`new DocsAPI.DocEditor(element, config)`. The links in the configuration are scoped to one version
of one file (read 15 minutes, saves 24 hours) and signed for the editor server, which is what a
browser holds too. An app's links also name its sign-in: once that has ended they are refused, and
the editor server is told to close the session at its next report. What it holds then and has not
saved is not kept, since a save is a write by an ended sign-in. An app's sessions have keys of their
own, so an app and a browser open on one version do not co-edit: each saves its own. While an
editor is open, poll `office-editor/status` every few seconds and open the file again when `own`
is false or `assistantWorking` changes: the assistant's turn waits (16 s) for that before it writes.

## Left out

`/api/v2/slides/print` answers a web page for the browser's print dialog. An app uses
`/api/v3/slides/pdf`, and the API never serves HTML from its origin.
