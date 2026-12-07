# The Office editor (Euro-Office)

Cerea connects directly to any Euro-Office (ONLYOFFICE-compatible) Document Server with a URL and a
shared JWT secret, no Nextcloud in between. Word, Excel and PowerPoint files of the **owner's own chat**
then open in that server's editor inside the side pane. Nothing configured: nothing changes (the preview
stays). User guide: [docs/office-editor.md](../office-editor.md). Operators:
[docs/office-editor-setup.md](../office-editor-setup.md). Licence: Euro-Office is AGPL-3.0, so it is its
own service from its own image; Cerea loads its `api.js` from it at run time and bundles none of its code
(ADR 0094).

## Where the code is

| Piece                                                | Does                                                                                                                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/lib/server/euroOffice/config.ts`                | The four settings, checked by `readEuroOfficeEnv` (pure, every rule tested). A bad setting keeps the editor **off** and says why at boot and on the Services page. |
| `.../jwt.ts`, `tokens.ts`                            | HS256 JWT; the links Cerea signs for one file version (`eo-file` 15 min, `eo-callback` 24 h) with a key only Cerea holds; the document key.                        |
| `.../ooxml.ts`                                       | The check on what the server hands back: a zip of the kind opened, entry and size limits, no unsafe paths; and the content digest (ignores dates and revision).    |
| `.../store.ts`                                       | `commitEditorSave`: the version rules below. `editorNewsFor`: what the assistant is told.                                                                          |
| `.../callback.ts`                                    | `handleDocumentServerCallback`: rate limit, JWT, link, key, allow-listed result URL, size cap, package check, then `commitEditorSave`.                             |
| `.../commandService.ts`                              | `forceSave` and `syncOpenEditor` (a signed Command Service call before the assistant reads).                                                                       |
| `.../health.ts`                                      | Reachable and version (`/healthcheck`, `/hosting/discovery`), cached; the first line an administrator finds in the logs when it is down.                           |
| `.../hook.ts`                                        | The two routes the server calls are answered before any session exists and may set no cookie; their signed path is logged as the route.                            |
| `routes/euro-office/{file,callback}/[token]`         | What the server calls. `routes/conversation/[id]/euro-office` (+ `/status`): what the page calls (owner only).                                                     |
| `utils/officeViewer.ts`, `OfficeEditorIsland.svelte` | `chooseOfficeViewer` is the one place that picks editor or preview; the island mounts `DocsAPI.DocEditor` and watches the file.                                    |
| `kit/` (`euro-office` profile, Caddy `/office`)      | The reference deployment. `./configure --office-editor bundled \| existing \| off`.                                                                                |

## Reading first, compact or full, and the phone

A desktop pane opens an editable file with `mode: "view"` (the editor's reading view: one header row, no
toolbar) and our bar above it has **Edit**; Edit reopens the same version with `mode: "edit"`, **Reading view**
goes back. While editing, **Compact** / **Full** choose `layoutCustomization` (`session.ts`). The two choices are
kept per user in this browser (`utils/officeEditorPrefs.ts`, `localStorage`); a phone ignores both. Switching is a
reopen, not a change: a view session closes with "nothing to save" and creates no version, the forced save before a
`doc_*` read and the version rules are as before. Reading follows the panel to the user's own saves too (status
route, `!editing`), so it never shows a stale version.

Customization tried against the v9.3.8 build (a page signed locally with the shared secret, 520 px wide):
`compactToolbar` folds the toolbar behind the tabs and `hideRulers` works; `hideRightMenu` alone left both side
bars, `layout: { leftMenu: { mode: false }, rightMenu: { mode: false } }` takes them away; `toolbarNoTabs` has no
effect (the tabs stay), so "compact" is the tabs in the header row with the toolbar behind them; the options change
nothing in view mode, which is already one header row. All are Euro-Office options, none is a paid-only one.
`features.*`, `leftMenu` and `statusBar` were not needed.

**Phone keyboard (the owner's report).** Cause: for `type: "mobile"` the editor's frame is `position: fixed`; inside
our full-screen pane (#499) that is the whole window starting below the pane's header, so its bottom 96 px, and the
round pencil that switches Word to editing, were off the screen (Playwright: "element is outside of the viewport").
In reading, tapping the text only shows a caret; no keyboard appears because nothing is being edited. With the frame
inside the pane (CSS in `OfficeEditorIsland.svelte`) the pencil is reachable and tapping it and then the text puts
focus on the editor's hidden input (`TEXTAREA#area_id`, the thing that raises the keyboard); the same editor page
outside Cerea does the same. Proven with a Pixel 7 profile and touch events in Chromium; real Android Chrome and iOS
Safari were not available.

## Live documents and snapshots (ADR 0135, `liveDocument.ts`, `liveDocumentStore.ts`)

An editable Office file has one **live document**: the working copy, a record in `liveDocuments` (one per
conversation and name) with its bytes in the `codeOutputs` bucket. **Versions are snapshots**: the rows of
`codeExecutionOutputs` as before (existing versions are snapshots; nothing was migrated). The editor opens,
and the file route serves, the working copy whenever the version shown is the newest; older versions open
read-only as themselves. The session's document key is the working copy's hash at open (`sessionSha` in the
session route's answer, which the island passes back to the status route).

A snapshot is taken on events only (rows carry `tool: "office_editor"`, `editorSession`, `snapshotLabel`):

1. the user asks: the editor's Save (`forcesavetype` 1), or **Save a version** (`POST .../euro-office/snapshot`,
   optional name; the editors are asked to save with `userdata: "snapshot"`, the name is read from
   `liveDocuments.pendingSnapshot`; with no editor open the working copy is the snapshot);
2. the last session closes with changes (status 2);
3. **before the assistant's write**: when the working copy holds changes in no snapshot, they are snapshotted
   ("Before the assistant's changes", `snapshotBeforeAssistant`) so the assistant's snapshot never contains
   them and "undo the assistant's turn" is "restore the snapshot before it". All assistant writes to files go
   through `storeAssistantDeliverable`; the write then becomes the working copy (the open editor reloads);
4. before a restore (the restore is a write through the same function).

Everything else only moves the working copy: the assistant's forced save before a read (`userdata:
"assistant"`), the editor's timer, a form. The assistant reads the working copy when it is ahead of the newest
snapshot (`readAheadForAssistant`, told once). Open sessions are **recorded** when opened for editing
(`liveDocuments.sessions`, with the snapshot each started from) and asked by key; a key the server does not know
is forgotten, as is a session that sends status 2 or 4. The one-version-per-turn rule for the assistant's own
writes is `utils/turnVersions.ts` (PR #511); a user's editing never joins an assistant turn.

Known limit: a session that was open on an older working copy and saves after the assistant wrote moves the
working copy back to its content (the close still keeps both as snapshots, rule 3 below).

## The assistant as a participant (ADR 0135 §2, `coeditor/`, `participant.ts`)

While a user has an editor open on a file, the assistant can join the same editing session as the
participant "Cerea assistant" and apply its edits live. Two parts:

- **The co-editor service** (`coeditor/`, image `cerea-coeditor`, kit profile `coeditor`): one
  headless Chromium per participant (about 0.6 GB each), a plugin inside the editor, and a small HTTP API
  behind a bearer token (`COEDITOR_TOKEN`): `GET /v1/info`, `POST /v1/participants` (join with a
  signed configuration), `POST /v1/participants/:room/ops` (typed operations), `GET .../text` (live
  content), `DELETE` (leave), `GET /health`. The operations are a fixed list (`src/ops.mjs`: `replace`,
  `insert_after`, `table_cell`, `comment` for Word; `set_cell` for Excel; `set_slide_text` for PowerPoint),
  each argument typed and bounded; the code that runs in the editor is static (`src/plugin/ops.js`),
  never taken from a request. Replacement is Search, Delete, AddText (`SearchAndReplace` does nothing
  with two participants). A tracked edit uses the participant's own "for me" track flag
  (`asc_SetLocalTrackRevisions`), so the other users are not told "Cerea assistant disabled Track Changes
  for everyone" (the document-wide flag, which an earlier version set and restored, showed that toast);
  where the editor has no such call the plugin falls back to the document-wide flag. The service never holds the editor's JWT secret: Cerea signs the
  configuration. It logs events, durations and counts, never a document's words.
- **Cerea's client** (`participant.ts`): `ensureParticipant` joins the newest open session of the file
  (the live document records `sha` and `messageId` per session so the configuration can be rebuilt
  with the same document key), as user `cerea-assistant:<conversation>` / "Cerea assistant", fast
  co-editing, plugin autostart, the editor loaded from the server's _internal_ address. One start per
  document however many calls ask. `applyOperations`, `readLiveContent`, `stopParticipant`.

**Lifecycle.** Started on demand, never without an open editor session (no session, no participant:
callers use the stored file). It leaves (1) when the user's last editor closes: the server's status 1
report lists who is left, and when only assistant users remain `onEditorUsers` stops it, before the
closing save (status 2 comes about 10 s after the last session leaves, so a participant that stayed
would hold it); (2) after `COEDITOR_IDLE_SECONDS` (60) without a call; (3) when its browser dies. At
most `COEDITOR_MAX` (3) at once; the next join is answered 429 (`busy`). The browser is limited to the
editor's origin and the service's own loopback by the service, and the compose service has no route out
(`editor` network, internal), a read-only root, no capabilities.

Run the service's tests with `cd coeditor && npm test` (a fake browser); the real editor is checked with
`coeditor/test/real-editor.mjs` and, through Cerea, with `tests/office-editor-live-real.spec.ts` (local only).

## The document tools on an open document (ADR 0135 §3, `liveTools.ts`, `documentTools.ts`)

With the co-editor on (`CHAT_COEDITOR_URL`), a call on the **latest version** of an Office file the user has
open goes through the participant (no `version` argument, no images, not a restore). Otherwise nothing
changes: no editor open, the service off, or the server no longer holding the session (checked with the
Command Service's `info`; a recorded session it does not know is forgotten) all mean the stored file.

- **`doc_outline` / `doc_read`** read the live content: no forced save, the user's last keystroke is in it.
  Word reads as `p1..`/`t1..` (top-level paragraphs and tables in order, the same numbering as the stored
  outline), Excel by sheet and range (displayed values; formulas are not part of the live read, 2000 rows by
  100 columns at most), PowerPoint by slide and shape number. The result says the document is open and live.
  If the live read fails, the call answers from the saved copy and says so.
- **`doc_edit`** takes the engine's operations; the participant can make: `replace_text` (whole body,
  `match_case`), `set_paragraph_text`, `insert_paragraph_after` (a paragraph anchor, no style),
  `set_table_cell`, `add_comment` with `find` (Word); `set_cells` with plain values or formulas, at most 200
  cells (Excel); `set_placeholder_text` with a shape number (PowerPoint). **Direct by default**;
  `track_changes: true` (Word) makes them tracked changes by "Cerea assistant" (`author` is ignored live:
  the assistant is one participant with one name). References mean the document as it was before the
  call (paragraph numbers are remapped across inserts of the same call); every reference is checked against
  the live document first and **nothing is applied when one is wrong**. An operation the participant cannot
  do (delete, add row, images, other styles, other scopes, anything with dates or styles) sends the **whole
  call** to the saved copy, as today, and the result says which operation and why; the assistant then
  leaves the old session (the editor reloads onto the new version). A live call that the editor stops
  halfway reports how many operations went in (the editor has no transaction).
- **Versions.** Before the first live write the editor is asked to save (`syncOpenEditor`), and the user's
  unsaved typing is snapshotted as "Before the assistant's changes" (milestone 1). After the operations the
  editor saves again and the working copy is kept as the assistant's version (`reason: "assistant"`,
  `tool: doc_edit`, the operations as the summary, on the assistant's message). It is recorded **with the
  editing session's key**: the status route then treats it as the session's own and the open editor is not
  reloaded onto it (a reload would end the co-editing session and drop what the user is typing). It is made
  by the same `storeDeliverable` path as every assistant write with author `assistant`, so the
  one-version-per-reply rule (`versionWriteFor`, `utils/turnVersions.ts`) applies: a reply's live edits update
  one version while it is still the newest; the user's snapshots (the "Before the assistant's changes" one
  included) are author `user` and end the reply's version, so the next live edit is a version of its own.
- **The first write and the user's keyboard.** Measured on Euro-Office v9.3.8 with real Chromium
  (`coeditor/test/typing-loss.mjs`: numbered tokens typed at a steady pace, one write at a chosen moment):
  the **first change a participant makes in a session makes the user's editor ignore the keyboard for
  about 0.8 s** (the keydowns arrive in the editor frame with focus in its text area, no text is entered,
  nothing is queued; about three 5-character tokens lost). It does not depend on the kind of change (a
  replacement, a tracked one and a comment all do it), a write that matches nothing and so changes nothing
  does not, a read does not, the join does not, and the second and later changes do not. So the service
  makes the first write of a Word session **wait for a pause in the user's typing** (the document's
  fingerprint unchanged for 1.2 s, at most 8 s: `quietMs`, `quietMaxMs`): with the pauses a person makes,
  the same run lost nothing (waited 1.6 s); a user who types without a pause for 8 s still loses that
  second. Excel and PowerPoint were not measured and do not wait.
- **Not live:** `look_doc` and `convert_document` still read the stored file.

## Snapshot rules (`commitEditorSave`)

An **editing session** is one document key: `HMAC(chat, file name, hash of the version it was opened on)`,
so two windows on the same version are one session (the editor's own co-editing) and a saved version gets a
new key, as the server requires. Rows the session saves carry `tool: "office_editor"`, `editorSession`,
`contentDigest`, `basedOnVersion`.

1. **One version per session.** The editor keeps what is typed in its own session. Cerea stores a version
   when the server reports (a) the editor was closed after changes (status 2), (b) the user pressed Save
   (status 6, `forcesavetype` 1), or (c) the assistant asked the editor to save so it could read
   (`forcesavetype` 0 / `userdata: "assistant"`; summary says so). A timer's or a form's forced save (2, 3)
   is acknowledged and ignored. **A save whose content digest equals the session's last saved version is not
   stored**, so Save then close, or Save pressed twice, adds one version, not two. The digest ignores
   `docProps/core.xml` and `docProps/app.xml`, which change on every save.
2. **A save never overwrites.** It is the next version, `derivedFrom` the version the session opened on.
3. **Ordering with the assistant.** If the newest version is neither the session's base nor one of the
   session's own saves (the assistant wrote one meanwhile), the save is stored as the newest version and records
   `supersededVersion`/`supersededSha256`; the assistant's version stays in the list, the summary says "started
   from version N (version M was made meanwhile and is kept)". It is recorded on the assistant's message (not the
   one the editor was opened from), so the panel lists it after the assistant's version; the status route hands
   its `update` (with that message id) to a page whose editor is on the assistant's version, which then reopens on
   it; the session route says `keptBoth` for it and the pane says the assistant's edit is kept. Seen on the real
   server: the user typed and the assistant edited in the same second (the editor had not yet told its server), v3
   assistant, v4 the user's, the editor ended on v4. Usually there is no conflict at all: a `doc_*`
   call first asks the editor to save (rule 1c), so the assistant's edit is built on the user's text, the editor
   reloads onto it (nothing unsaved) and the old session closes with the same content as its last save: rule 1
   drops it, so the close never shadows the assistant's version. A conflict needs the user to type after the
   assistant read and before it wrote.
4. **Older versions** open `mode: "view"`; the session route answers `view` for any version but the newest.

`doc_*` results: `loadDocument` runs `syncOpenEditor` (forced save, wait up to 10 s) and then
`editorNewsFor`, which, for a user's save the assistant has not read yet (`modelSeen`), puts `user_edit` first
in the result ("The user edited this document in the Office editor (version N, started from version M)...",
and, for a conflicting save, which version it does not contain). Told once per version.

## Security (each one has a test)

- Links Cerea signs are scoped to chat + file + version, 15 min (file) / 24 h (callback), signed with a key
  derived from `CHAT_SECRET_KEY` (else from the shared secret); the file route also needs the server's JWT; every
  failure is a 404.
- The server's calls are believed only when their JWT verifies (header `payload` or body `token`); what was
  signed is acted on, never the unsigned copy.
- A result URL is fetched only if `toServerUrl` accepts it (same origin and path prefix as the configured
  server, rewritten to the internal address; no credentials, no `..`); `redirect: "error"`; 60 s; capped stream;
  then `inspectOoxml`.
- No cookie either way: the server's routes run before any session is looked up (`hook.ts`), outgoing
  Command Service calls carry only `content-type` and the signed `authorization`.
- Rate limits: per caller address and per file, on both routes (`rateLimit.ts`).
- Logs: the route id, never the signed path (`loggablePath`, `safeRequestFields`); errors name the setting,
  never the secret.

## Failure modes (decided)

- **Server down or unhealthy:** the layout's `euroOfficeEnabled` is `editorLooksUp()`: configured and not
  known to be down, from a cached probe (30 s up, 5 s down, refreshed in the background, never waited for), so
  while it is down pages show the plain preview at once. The first open after it went down gets a 503 from the
  session route and shows the preview with one line; the log says so once a minute. The editor failing to open
  within 60 s does the same.
- **Server restarted during a session** (tried on the real server): the editor says "Connection is lost", then
  "Connection is restored" about a minute later, the typed text is still there and the close saves it as a version.
  The kit keeps the server's database in a volume.
- **Signed out while editing** (tried on the real server: cookies cleared mid-session): editing and saves go on
  (no cookie is involved) and the close saved the typed text as a version; the page notices a status answer that is
  a redirect or not JSON, stops polling and says so. A session open longer than 24 h can no longer save (the
  callback link expired): reopen.
- **Two windows of the owner:** one session (same document key), the editor's own co-editing. Not tried on the
  real server. **Another user:** not the owner, so the preview; the
  editor is never offered on a shared link.
- **Several chat replicas:** nothing is kept in process except rate counters; sessions are found from the
  files' own records.

## Testing

Unit and route tests run in CI (`src/lib/server/euroOffice/*.spec.ts`, `src/routes/euro-office`, kit
`tests/test_euro_office.py`, `test_configure.py`). The real server (a 4.2 GB image) is **not** pulled in CI: a
Playwright contract spec (`tests/office-editor.spec.ts`) runs the whole page flow against a stub Document
Server that signs and calls back like the real one. The real thing was run end to end on a throwaway kit stack
(see the PR) with the numbers in docs/office-editor-setup.md.
