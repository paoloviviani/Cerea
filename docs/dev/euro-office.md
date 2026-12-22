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
| `.../commandService.ts`                              | `forceSave` and `syncOpenEditor` (a signed Command Service call before the assistant reads): the one editor-specific call of the turn lock.                        |
| `src/lib/server/documents/live/`                     | Editor-neutral: the working copy and snapshots (`liveDocument.ts`, `liveDocumentStore.ts`) and the turn lock (`turnLock.ts`).                                      |
| `.../health.ts`                                      | Reachable and version (`/healthcheck`, `/hosting/discovery`), cached; the first line an administrator finds in the logs when it is down.                           |
| `.../hook.ts`                                        | The two routes the server calls are answered before any session exists and may set no cookie; their signed path is logged as the route.                            |
| `routes/euro-office/{file,callback}/[token]`         | What the server calls. `routes/conversation/[id]/euro-office` (+ `/status`): what the page calls (owner only).                                                     |
| `utils/officeViewer.ts`, `OfficeEditorIsland.svelte` | `chooseOfficeViewer` is the one place that picks editor or preview; the island mounts `DocsAPI.DocEditor` and watches the file.                                    |
| `kit/` (`euro-office` profile, Caddy `/office`)      | The reference deployment. `./configure --office-editor bundled \| existing \| off`.                                                                                |

## Reading first, Full or Text view, and the phone

A desktop pane opens an editable file with `mode: "view"` (the editor's reading view: one header row, no
toolbar) and our bar above it has **Edit**; Edit reopens the same version with `mode: "edit"`, **Reading view**
goes back. A desktop gets one `layoutCustomization` (`session.ts`, the compact toolbar) in both modes; the only
choice is **Full** or **Text view** (`type: "mobile"` in the pane), kept per user in this browser
(`utils/officeEditorPrefs.ts`, `localStorage`; an older stored `compact`/`full` reads as Full, `readingFirst` is
ignored); a phone ignores it. The earlier non-compact desktop layout and the "open for reading first" setting were
dropped as knobs nobody needed (#525). Switching is a
reopen, not a change: a view session closes with "nothing to save" and creates no version, the forced save before a
`doc_*` read and the version rules are as before. Reading follows the panel to the user's own saves too (status
route, `!editing`), so it never shows a stale version.

Customization tried against the v9.3.8 build (a page signed locally with the shared secret, 520 px wide):
`compactToolbar` folds the toolbar behind the tabs and `hideRulers` works; `hideRightMenu` alone left both side
bars, `layout: { leftMenu: { mode: false }, rightMenu: { mode: false } }` takes them away; `toolbarNoTabs` has no
effect (the tabs stay), so the desktop layout is the tabs in the header row with the toolbar behind them; the options change
nothing in view mode, which is already one header row. All are Euro-Office options, none is a paid-only one.
`features.*`, `leftMenu` and `statusBar` were not needed.

**The phone editor's own "desktop mode" (#544).** In v9.3.8 the mobile bundle (`documenteditor/mobile/dist/js/app.js`)
shows a "desktop" button in its header whenever the device is not a phone (`!Device.phone`), so Text view in a desktop
pane has it and it cannot be hidden: the documented `editorConfig.customization.mobile.disableForceDesktop` ("hide
or show UI option") is read only by `api.js` (`correct_app_type`), where it makes the script ignore the sticky
`localStorage["asc-force-editor-type"] = "desktop"` flag, not by the bundle, so the button stays. The button posts
`onSwitchEditorType { type: "desktop", restart: true }`; with no `events.onSwitchEditorType` handler `api.js` stores
that flag in the page's own storage and calls `window.location.reload()`. So the island defines the handler (the
press becomes **Full**: switch state, reopen, no reload, no flag), sets `mobile.disableForceDesktop: true` for the
phone editor (a stale flag cannot turn it into the desktop editor), and clears the stale flag on mount. Clicking
the chosen view again reopens it. A phone never shows the button. Tried against a throwaway v9.3.8 container
(screenshots in the PR).

**Phone keyboard (the owner's report).** Cause: for `type: "mobile"` the editor's frame is `position: fixed`; inside
our full-screen pane (#499) that is the whole window starting below the pane's header, so its bottom 96 px, and the
round pencil that switches Word to editing, were off the screen (Playwright: "element is outside of the viewport").
In reading, tapping the text only shows a caret; no keyboard appears because nothing is being edited. With the frame
inside the pane (CSS in `OfficeEditorIsland.svelte`) the pencil is reachable and tapping it and then the text puts
focus on the editor's hidden input (`TEXTAREA#area_id`, the thing that raises the keyboard); the same editor page
outside Cerea does the same. Proven with a Pixel 7 profile and touch events in Chromium; real Android Chrome and iOS
Safari were not available.

## Live documents and snapshots (ADR 0135, `documents/live/liveDocument.ts`, `liveDocumentStore.ts`)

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
   through `storeAssistantDeliverable`; the write then becomes the working copy (the editor reopens on it when the turn ends, see below);
4. before a restore (the restore is a write through the same function).

Everything else only moves the working copy: the assistant's forced save before a read (`userdata:
"assistant"`), the editor's timer, a form. The assistant reads the working copy when it is ahead of the newest
snapshot (`readAheadForAssistant`, told once). Open sessions are **recorded** when opened for editing
(`liveDocuments.sessions`, with the snapshot each started from) and asked by key; a key the server does not know
is forgotten, as is a session that sends status 2 or 4. The one-version-per-turn rule for the assistant's own
writes is `utils/turnVersions.ts` (PR #511); a user's editing never joins an assistant turn.

Known limit: a session that was open on an older working copy and saves after the assistant wrote moves the
working copy back to its content (the close still keeps both as snapshots, rule 3 below); the turn lock
prevents this for sessions it locked.

## Turn-based editing (ADR 0135 amendment)

Code: `documents/live/turnLock.ts`.

The user and the assistant take turns on a file; there is no live co-editor. The only editor-specific parts are
the forced save (`syncOpenEditor`) and the page reopening its editor; everything else is neutral, so a client-only
editor would use the same lock.

**Keyed on the file, not the editor.** The lock is `liveDocuments.turnLock` for (conversation, file name) and a turn's message id; nothing in it is Euro-Office's. The editor-specific parts are a thin adapter: save (`syncOpenEditor`), switch to reading, reopen (the island). Another editor for another kind of file would plug into the same three.

**Trigger.** `loadDocument` (the one path of `doc_outline`, `doc_read`, `doc_edit` and the template reads) calls
`lockForAssistantTurn({conversationId, messageId, abortSignal}, name)` before anything is read: from the **first
read**, not only the first write, so the assistant never edits text the user is about to change. It locks only
when Euro-Office is configured and the live document has an open **editing** session (`sessions`; a reading-only
pane is not one). A turn that does not touch the file, a file with no editor open, and a deployment without the
editor lock nothing (and, with no editor, make no call to a server: regression-tested). Once per turn and file:
parallel calls share one lock (`taking`), later calls only renew the lease.

**Sequence.**

1. `syncOpenEditor`: forced save of every open session; a key the server does not know is forgotten. No session
   left: nothing to lock.
2. `liveDocuments.turnLock = {messageId, keys, lockedAt, leaseUntil}` (no `sha` yet).
3. The page sees `assistantWorking` in its next status check (2 s), saves nothing itself, and reopens the file:
   the session route answers **`mode: "view"`** while the lock holds (any mode asked, desktop or phone) and sets
   `turnLock.reopenedAt`. The tool waits for `reopenedAt` or for the sessions to go (`closeWaitMs` 12 s; a
   second window of the user gets `settleMs` 2.2 s more, one status check).
4. One more `syncOpenEditor` (the user's last words), then `turnLock.sha = workingSha`: the lock is armed and the
   tool reads the working copy. The editors stay on the same document key as the reading editor (the server
   holds one document per key), so the closing save is not waited for.

**The user's last words** (measured on the real server, v9.3.8). The editor does not send keystrokes to its
server one by one: it sends what was typed when typing pauses (about 1.5 s), and a forced save only sees what
the server has. A user typing without a pause has an unsent tail that a forced save cannot reach. So on the
lock the page makes the editor `inert` (nothing more is typed), leaves it up to `FLUSH_MS` (10 s, until the editor says it has no unsent changes) to send what it
holds, then reopens in reading (meanwhile the server keeps asking the editors to save, every 2 s); the server's second save (step 4) takes it. Whatever the editor still
sends later (its own close, about ten seconds after it left the document) arrives as a closing save from a
locked session and is a **side version**: dropped when a version or the working copy already holds the same content, else kept as
"Your unsaved typing, kept" (`sideVersion: true`, `latestAt` just before the newest), never the working copy and
never the current version; the pane says so once (`sideKept` in the status route). The lock's keys are kept in
`liveDocuments.lockedKeys` until the editor's closing report arrives, so this holds after the turn too. Real-server runs (desktop and phone editor, typing in bursts with 2.5 s pauses): every word typed
before the page saw the lock was kept, and so were the ones typed into the editor just after. Typing with no pause at all (55 words, 34 before the
lock): with a 3 s wait every unsent word was lost; with the wait for the editor to send, **none** was lost, but
they arrive as the side version after the assistant's result, not before it: the assistant did not read them
that turn (a forced save of the editor, whose document had them, still returned nothing).

**Versions.** Unchanged rules: `storeAssistantDeliverable` snapshots the user's unsnapshotted working copy as
"Before the assistant's changes" before the turn's first write, and the turn's writes are one version
(`versionWriteFor`, #511). The lock adds none.

**Release.** `releaseTurnLock(conversationId, messageId)` clears the lock (and stops the heartbeat) at the end of
`textGeneration` (a `finally`: finished, failed), from the call's `abortSignal` (stopped, turn cap) and nowhere
else. The page sees `assistantWorking: false` and reopens in edit mode on the version it shows (the pane follows the
assistant's newest version as before). Sessions opened by several tabs all poll the same status, so all lock and all
reopen.

**Lease: no stuck editor.** The holder renews `leaseUntil` every 20 s while the turn runs (`timing.heartbeatMs`);
`lockActive` is "has a lock **and** `leaseUntil` is in the future" (90 s, `timing.leaseMs`) and is the only thing
the status and session routes read. A server that dies mid-turn (restart, crash) stops renewing, so the lock stops
counting within 90 s on its own, no sweep. A lock of a dead turn never holds the next turn out: taking replaces
it. A parked turn that resumes locks again with its first tool call.

**Late saves** (`callback.ts`, `lockedSession`, `lockedSessionMayWrite`). While the lock is settling (no `sha`),
the locked sessions' saves move the working copy as usual, and a closing save (status 2) is "working", not a
snapshot, so "Before the assistant's changes" is the snapshot of the user's words. Once armed, a save from a
locked session moves the working copy only while it still equals `sha` (the assistant has not written); after
that a forced save is dropped and a closing save is a side version (above).

**What the page does** (`OfficeEditorIsland.svelte`, `turnChanged`): on `assistantWorking` it remembers whether
the user was editing (desktop Edit, text view, or a phone), reopens in reading and shows the note
(`chat.file_view.editor_assistant_working`); Edit is disabled. A pane that was only reading shows the note and
does not reload. When the lock goes it reopens for editing if it was editing. The status poll is 2 s.

**Not covered.** `execute_code` runs that write a file of the same name are deliverables, not document-tool
calls: they take no lock (the page's "changed meanwhile" path handles a version written under an editor with
unsaved text). A window that never answers (browser asleep) costs the assistant `closeWaitMs` once per turn, and
whatever it typed afterwards is kept as a version of its own.

## Snapshot rules (`commitEditorSave`)

An **editing session** is one document key: `HMAC(chat, file name, hash of the version it was opened on)`,
so two windows on the same version are one session (the editor's own co-editing) and a saved version gets a
new key, as the server requires. Rows the session saves carry `tool: "office_editor"`, `editorSession`,
`contentDigest`, `basedOnVersion`.

A user's save is stored by `server/execution/userVersion.ts`, which the PDF viewer's saves share
([document-tools.md](document-tools.md), "PDF viewer saves").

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
  derived from `CHAT_SECRET_KEY` (else from the shared secret); the file route also needs the server's own download
  token (`isDownloadRequestFor`: a signed token that names this very file link in `url` or `payload.url` and
  carries no `document` or `editorConfig`, so the editor configuration a browser holds is refused); every failure
  is a 404. The callback likewise refuses a body that carries an editor configuration.
- The kit's proxy passes only the editor's own paths under `/office` (an allow-list in `kit/caddy/Caddyfile`,
  tested against the real Caddy image in `kit/tests/test_caddy_office_paths.py`; the list is the set of paths a real
  v9.3.8 desktop and phone session asked for). Everything else answers 404, including `/welcome`, `/index.html`
  (the version) and `/healthcheck`, and so does any path with `..`, a backslash or an encoded dot, slash or
  backslash, because the server folds those back to a path the list does not allow. A new server version that
  asks for another path shows as a 404 in the proxy's log: add it to the list and the test.
- The page runs the server's `api.js` in Cerea's origin; that is the editor's integration model and cannot be
  pinned by a hash (it changes with the server). The app sets no `script-src` today (only `frame-ancestors`), so
  naming the Office origin there would first need nonces for SvelteKit's own inline start-up script. Not done; the
  setup guide says plainly that a connected server is trusted like Cerea itself.
- A server-signed save report can be replayed for as long as its token lives (the server's outbox tokens last
  about five minutes, with a minute of clock tolerance). Replay is harmless: the same content digest in the same
  editing session is dropped, so no second version is made. The per-process session locks and rate counters are the
  same with several chat replicas: each counts for itself, and a Save and a close reaching different replicas can
  each store the same content once.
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
