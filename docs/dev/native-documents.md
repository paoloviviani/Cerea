# Native documents: the editor (C273)

A `markdown` artifact is a native document: it is shown rendered, edited in place with
Milkdown **Crepe** 7.24.0 (MIT) and never shown as source (no Preview/Code switch, no
"view Markdown", no side by side). Issue #538 (spike #532).

## Where things are

- `src/lib/utils/markdownEditor.ts`: builds the editor (lazy chunk: it is imported on the
  first **Edit**). Crepe with its fixed top bar, selection toolbar, slash menu, math
  (KaTeX) and code highlighting; its `ai` feature is off. `preserveSource: true` keeps every
  block the user did not touch byte for byte. A leading front-matter block is split off
  before the editor sees the text and put back in front of what it writes
  (`splitFrontMatter`). **Σ is one thing, an inline equation, in both toolbars**
  (`makeInlineEquation`, wired through Crepe's `buildTopBar`/`buildToolbar`): an empty
  `math_inline` (value one space, which writes nothing: Crepe's formula editor cannot open
  on an empty string) after the selection; a selection that contains `\`, `^` or `_` is
  converted with Crepe's `ToggleLatex`; words are never converted. A display equation is a
  code block with language LaTeX (`latexLanguage.ts` puts it in the block's otherwise empty
  language list; Crepe writes it as `$$ ... $$`); the slash menu's entry is "Equation
  block" with its own icon. `makeSelectionToolbarBelow` moves the selection toolbar below
  the selection (Crepe puts it above, over the previous line). `makeToolbarOperable` names the toolbar and makes it keyboard
  operable (Crepe's buttons act on `pointerdown` only: a keyboard activation, a `click`
  with `detail` 0, is turned into the pointerdown).
- `src/lib/components/chat/ArtifactEditor.svelte`: one editing session (Edit .. Done /
  Cancel), the heartbeat, the lock handling, the save.
- `ArtifactPanel.svelte`: Edit button, no Code tab and "Document" footer for a
  document, `DocumentExportMenu.svelte` (Word, PDF, Make a Word file).
- `src/lib/server/artifactEdits/`: `store.ts` (editors, user versions), `lockTarget.ts`
  (the text-document side of the turn lock), `exportDocument.ts` (the conversion).
- Routes under `src/routes/conversation/[id]/`: `artifact-edit` (`beat`, `save`, `ack`,
  `close`), `artifact-edit/image` (a picture), `artifact-export` (GET download, POST make
  a Word file in the chat).

## Look and line breaks

`markdownEditorTheme.css` draws the document like the reading view (`prose prose-sm` plus the
chat-density rules in `styles/main.css`: 14px text, h1 1.6em, h2 1.07em, h3 .96em, the same
margins, tables with a line under each row), so Edit does not make the page jump. The top bar is
one row at every width (28px buttons, 32px on a touch screen); `makeToolbarFit` hides what does not
fit (`data-overflow`) and lists it in a "more" menu that presses the real, hidden buttons. A table
uses `table-layout: fixed` at the pane's width and wraps its cells, so the editor never scrolls
sideways.

A single newline in the Markdown is a line break (the chat's renderer uses `breaks: true`). Crepe
already keeps such a newline as a "soft" `hardbreak` node (`data-is-inline="true"`, written back as
`\n`, never as two spaces) and draws it as a space; CSS draws it as the break it is, so the saved
Markdown does not change. The Word file (`markdown_blocks` in `documents/.../spec.py`, a paragraph
and a quote) and the PDF (`printMarked` in `office/gotenberg.ts`, `breaks: true`) follow the same
rule. Models that hard-wrap paragraphs at a column now get a line break at each wrap in all three.

## Versions

A hand edit is a `user` version (`utils/turnVersions.ts`). It is stored in its own
collection, `artifactEdits` (one row per edit, naming the assistant answer the edited
version belongs to), never on the message: a turn saves the conversation's `messages`
wholesale and would overwrite an edit pushed while it runs. Every loader that builds
artifacts adds them back as `Message.artifactEdits` (`server/artifactEdits/rows.ts`,
`withArtifactEdits`) and `collectArtifacts` folds them into the registry, so cards, the version list, share links, the version prune
and the model's `read` all see it. One editing session is one version: later saves of the
session change it (`ArtifactEdit.session`), unless another branch has since written below the
message it counts from: then this branch gets an edit of its own (`writtenElsewhere`). A save built on a version that is no longer
the latest is refused (409).

Version numbers are counted on a branch of the chat, as the page counts them
(`server/artifactEdits/branch.ts`): the path to the message that made the version, or, with no
message named, the path to the newest message that writes the artifact.

Two branches can share the answer an edit is stored on. When a branch below that answer writes
the artifact, the edit carries `branchId`, a message of the branch it was made on, and counts only
on paths that contain it (`editBranchId`). An earlier hand edit does not count as a write of its
own message, so a retry there keeps the later edits too. So `collectArtifacts` and `userEditPlacements` take the
whole path, questions included, and a version is named by `branchId ?? messageId` when it is shared
or exported ("Delete older versions" names the current one the same way). An editor saves with the message, leaf and base version it opened on.

## The turn lock

`server/documents/live/turnLock.ts` is editor-neutral (ADR 0135, amended: turn-based):
the lease, the heartbeat, once per turn and file, parallel tool calls sharing one lock and
the release at the turn's end. A kind of editor is a `LockTarget` (`take`, `renew`,
`release`): Euro-Office (the live document, a forced save, the page reopening in reading)
is the default target; `artifactEdits/lockTarget.ts` is the text-document target. The
`artifact` tool calls `lockForAssistantTurn(call, identifier, artifactLockTarget)` on its
first `read`, `update` or `rewrite` of the turn; `textGeneration` releases every target at
the turn's end.

The text-document lock lives in the `artifactEditors` collection (one row per
conversation and document: the open editors, each with its last heartbeat, and the lock;
rows expire after a day). An editor beats every 1.5 s and learns of the lock from the
answer; it saves, acknowledges and goes read-only; the turn waits for the
acknowledgements (up to `timing.ackWaitMs`). When the lock is gone the editor reopens. If
the turn ran in another window the page first re-fetches the conversation
(`ArtifactPanel.refreshConversation`), so the editor opens on the assistant's result.

## Tables

The table grid (`TableGrid.svelte`, ADR 0136) uses the same protocol with
`src/lib/utils/artifactEditLink.svelte.ts` (`ArtifactEditLink`: heartbeat while an editing
session is open, `save`, `ack`). `ArtifactPanel` gives the grid `onsave(csv, session)`,
`locked` and `onediting`; one `user` version per session (`session` is the grid's own
uuid), the lock saves the grid first (`beforeAssistant`) and the conversation is fetched
again when a turn from another window ends. `EDITABLE_ARTIFACT_TYPES` in `store.ts` lists
the types that can be saved (`markdown`, `table`).

## Pictures

A picture added in the editor is stored with `writeAttachment` (the chat attachment store,
same limits) and the Markdown holds `![alt](cerea-file:<sha256>)` (`utils/documentFiles.ts`),
never a `data:` URL. The page shows it through `/conversation/<id>/output/<sha256>`
(`showFileRefs` for the rendered view, Crepe's `proxyDomURL` in the editor). Exports read
the bytes with `downloadFile(sha256, conversationId, { raw: true })`. The `artifact` tool
guidance tells the model to keep these references when it rewrites a document.

The assistant places a picture by naming a file of the chat: `![alt](chart.png)`,
`/mnt/data/<name>` or `/mnt/output/<name>` (`artifactEdits/placePictures.ts`, `markdown` only).
Before the block is stored the address becomes the reference; alt text and title stay.

- **Reading the pictures** (`picturesIn`): line by line like the exporter, outside fenced blocks
  and single-line code spans, one bounded regular expression per line. It does **not** see
  reference-style pictures (`![a][b]`), a picture broken over lines, a title with `\"` in it, or
  the outer one of a picture in a picture, and none after a fence the exporter would count as
  still open; those stay as written. It does read indented code and
  HTML comments. The exporter keeps its own, narrower expression.
- A placed picture is written as `![alt](cerea-file:<hash>)` or with `"title"`: nothing round the
  address, brackets in the alt text turned into parentheses, so the reading view, the exports, the
  Word service and shared pages all take it. An accepted hand-written reference is rewritten the
  same way. In an `update` where only the address is new, only the address changes.
- Lookup is `findConversationFile` (this chat, this branch, withheld files refused). Bytes equal to
  a withheld attachment are refused under any name. The bytes decide the type. A produced file is
  copied to the attachment store, because deliverables expire.
- AVIF is converted on placement, because the editor and the exports do not take it: JPEG
  (quality 90) when opaque, PNG when something shows through, orientation applied. The converted
  bytes give the hash, count against the limits and are what is stored; a damaged file is an
  error. The copy records `metadata.convertedFrom`, so `withholdStoredFile` of the original
  withholds it too. An `old_str` that names an AVIF picture by file does not match: it has to quote
  the reference.
- Exports turn WebP into PNG; an opaque one whose PNG is over 2 MB becomes JPEG (quality 90), so
  that a photo does not fill the exports' 20 MB.
- A sandbox path that does not resolve is an error. A bare name that is no file of the chat
  stays as written (a README's `logo.png`) and the result says so. Folder paths, web and
  `data:` addresses are never touched.
- The exports' limits (20 and 20 MB, over the distinct `cerea-file:` references; `data:` and web
  addresses are left to the exports) apply when a call adds one, so a document
  already over them can still be edited. Each name is resolved once, and the call is refused before reading a file that the stored records say cannot fit.
- In `update`, an `old_str` that names a picture by file also matches its reference, including the
  hash a file had before it was remade in the same turn (`earlierShas`).
- A later version of the file is picked up only when it is named again.
- The reading view shows the alt text of an address that only names a file (`safeLinkTarget`
  refuses relative names and `/mnt/data/`, `/mnt/output/`).

## Tests

- `src/lib/utils/markdownEditor.svelte.test.ts` (client project): the **48-construct round-trip
  fixture** (`src/lib/utils/__fixtures__/documentRoundTrip.json`) comes back byte for byte,
  an edit changes only its block, front matter survives, a stored picture is shown through
  its reference, the toolbar is named and operable from the keyboard.
- `src/lib/server/artifactEdits/artifactEdits.spec.ts`, `documents/live/turnLock.spec.ts`:
  versions and the lock, real Mongo.
- `artifactEdits/placePictures.spec.ts`: reading (with its timing), placing, limits, withholding.
- `src/lib/utils/editorLicences.spec.ts`: every package in the editor's dependency closure has
  an OSI-approved licence.
- `tests/native-editor.spec.ts` (e2e, desktop and a phone viewport): edit, versions, lock,
  another window, pictures, Make a Word file, front matter, the table-cell typing case.

## Licences

`@milkdown/crepe` 7.24.0 (pinned exactly) and the packages it adds to the lockfile (the
`@milkdown/*` packages, `prosemirror-*`, `vue` and `@vue/*` (Crepe's components),
`remark-*`, `micromark-*`, `mdast-*`, `unified`, `unist-*`, `clsx`, `lodash-es`,
`@floating-ui/*` and others) are all MIT. KaTeX (MIT), CodeMirror (MIT) and DOMPurify
(MPL-2.0 OR Apache-2.0) were already dependencies. Adding the package needs `npm install
--force` because of an existing peer-dependency conflict in the repository.

## Mermaid diagrams (C273)

A code block in language `mermaid` is a diagram everywhere a document is shown or exported.

- **One setup**: `utils/mermaid/config.ts` (`securityLevel: "strict"`, no click callbacks, `htmlLabels: false`,
  `neutral` or `dark` theme), used by the read view, the editor, the server renderer and the shared page. The
  Mermaid artifact's own sandboxed frame has the same settings but loads Mermaid from the CDN (that frame has no
  build); everything else bundles the `mermaid` package (a lazy chunk, loaded by the first diagram).
- **Read view**: `MarkdownRenderer diagrams` (the pane passes it) draws a closed fence with
  `MermaidDiagram.svelte`; a diagram that does not parse shows its source and a short reason. The chat's own
  code blocks keep the preview button.
- **Editor**: Crepe's code-block preview (`renderPreview`, `previewDiagram` in `markdownEditor.ts`): the drawing
  under the source, redrawn 350 ms after the last keystroke; Crepe sanitises the SVG. Undo, copy and paste are
  the code block's own.
- **Exports** (`server/documents/diagrams.ts`, `mermaidRender.ts`): each closed fence is drawn to a PNG (light
  theme, twice the screen resolution) by the stack's boxed browser (`PLAYWRIGHT_WS_ENDPOINT`, the same
  `route.fulfill` jail as the slides PDF: the page is served from memory, every other request is aborted, the
  CSP allows only the two scripts served there, the source reaches the page as data) and put back as a picture
  whose description is the source; the pictures then follow the picture rules (`nativeExport.ts`). No renderer,
  a failure or a diagram that does not parse leaves the code block and adds a note. The document service itself
  draws nothing: a fence that reaches it stays a code block with a note. Why this renderer: Gotenberg's Chromium
  runs without JavaScript, a Node-side DOM cannot measure text, and a render in the page would have to travel
  with every download link and miss every export that does not start in the page.
- **Shared page** (`server/sharing/diagrams.ts`): the viewer runs no script, so the diagrams are drawn by the
  same renderer, kept in a small cache by source, and embedded as `data:` pictures.
- **Not done**: a Markdown deck's (`slides`) diagrams, and a PDF at vector quality (the PNGs are at 2x).
