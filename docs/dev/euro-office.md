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

**Phone keyboard (the owner's report).** Cause: for `type: "mobile"` the editor's frame is `position: fixed`; inside
our full-screen pane (#499) that is the whole window starting below the pane's header, so its bottom 96 px, and the
round pencil that switches Word to editing, were off the screen (Playwright: "element is outside of the viewport").
In reading, tapping the text only shows a caret; no keyboard appears because nothing is being edited. With the frame
inside the pane (CSS in `OfficeEditorIsland.svelte`) the pencil is reachable and tapping it and then the text puts
focus on the editor's hidden input (`TEXTAREA#area_id`, the thing that raises the keyboard); the same editor page
outside Cerea does the same. Proven with a Pixel 7 profile and touch events in Chromium; real Android Chrome and iOS
Safari were not available.

## Versions: the rules (`commitEditorSave`)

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
