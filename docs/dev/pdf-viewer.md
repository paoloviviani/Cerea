# The PDF viewer

`src/lib/components/chat/PdfViewer.svelte` is the toolbar, `src/lib/utils/pdfViewer.ts`
sets up pdf.js's own viewer components (`PDFViewer`, `EventBus`, `PDFLinkService`,
`PDFFindController` from `pdfjs-dist/legacy/web/pdf_viewer.mjs`), and
`src/lib/utils/pdfRender.ts` loads the library and opens a document. Reading never
changes a file: no scripting (no sandbox, no `PDFScriptingManager`), XFA off, the
annotation editor `DISABLE`d, and `AnnotationMode.ENABLE`, which draws form fields as
pictures of their values. Only after **Edit** is the document opened again with the
editor and `ENABLE_FORMS` (see Editing below).

## Traps

- **The global.** `pdf_viewer.mjs` reads `globalThis.pdfjsLib` as it is evaluated, so it
  is imported only after `pdf.mjs` and the assignment. Its version must match the
  library's exactly (the constructor throws).
- **Image names.** pdf.js makes a note's icon address as `imageResourcesPath` +
  `annotation-` + the name the file gives the note + `.svg`, unescaped (`#2F` in the file
  is a slash), so a file could make the browser request any path on this origin, with the
  user's cookies. `imageResourcesPath` ends in the one icon file and `#`, so all of that is
  the fragment, which is never sent: every note and attachment has the same icon. After
  an upgrade, look for any new place where text from the file becomes an address.
- **Embedded media.** pdf.js draws a play button for a RichMedia, Screen or Sound
  annotation, and a click loads the embedded file with the MIME type the file names: an
  HLS playlist (`audio/mpegurl`) makes the browser fetch any address, with the user's
  cookies and no question asked. `linkService.getAttachmentContent` returns `null`, the
  only way the button gets content, and `.mediaAnnotation` is hidden. After an upgrade,
  look for any other way embedded bytes reach the page.
- **The copy listener.** pdf.js puts a hidden element before the pages and listens for
  `copy` on the whole document: a selection that spans the element, which select all
  anywhere in the app does, copies the PDF's text instead. `pdfViewer.ts` takes the
  element out of the document on `pagesinit`. Copying selected PDF text is the text
  layer's own handler. There is no "copy the whole PDF".
- **The container** must be `position: absolute` and have a height. In a box of no height
  nothing is drawn: a component test must give the pane one. It always has a vertical
  scrollbar (`overflow-y: scroll`): if the scrollbar came and went, a page about as tall
  as the pane would be refitted to the width with and without it for ever. Headless
  Chromium hides scrollbars, so the e2e spec turns that off.
- **The stylesheet** is written for a whole page (`:root`, `color-scheme`, `.dialog`).
  `scopePdfViewerCss` in `vite.config.ts` nests all of it under `.cerea-pdf`. After a
  pdf.js upgrade, check it still has no `@keyframes` or `@font-face`, which cannot be
  nested. pdf.js reads `--freetext-padding` and `--outline-width` from
  `document.documentElement`, so the plugin also declares those two on the real `:root`: without
  the first, a text note is saved at `NaN` (`pdfRootVariables.spec.ts` fails if a release reads
  others, and the save refuses such numbers). Tailwind's `box-sizing: border-box` has to be undone on `.page`, or the text
  layer no longer sits on the drawing; the rule that does it has no specificity
  (`:where`), so that pdf.js's own `box-sizing` rules (bordered links) still win.
- **The first page** is read before the viewer is set up: with a broken page tree pdf.js
  shows an empty pane and only logs.
- **Very long files.** Above 10,000 pages pdf.js shows one page at a time and scrolling
  does not reach the others. The page number, search and contents still do.
- **Canvases are recycled.** Only pages near the view have one, and `.page` elements
  exist for all of them. Never keep state on a canvas or a page's layers.
- **Links** go through `linkService.addLinkAttributes`, which Cerea replaces: no `href`,
  only http(s) and mailto, always through `ExternalLinkModal`. A new way of opening
  something from a file (an attachment, a `downloadManager`) needs the same care; there
  is no download manager today.
- **Resizing.** pdf.js does not follow its container by itself: the `ResizeObserver` in
  `pdfViewer.ts` calls `update()` on any change of size (or pages stay blank) and refits
  when the width changed and the scale is `page-width`.
- **Going back to a place** (after Edit, Stop editing or a save) waits for `pagesPromise`, which
  needs every page of the file, so it can come seconds after the pages are usable. Only the zoom
  is set at once. A wheel or pointer on the pages, typing in one of their fields, a turn, zoom,
  search or contents entry, or any other scroll since the zoom was set (keys, assistive technology,
  the browser's search) drops the saved position, checked in the frame that would scroll. Until
  then `viewState` returns it, so a second rebuild does not lose it.
- **Zoom in the file.** `ignoreDestinationZoom` on the link service: a link or contents
  entry would otherwise set any zoom and end fit to width.
- **Escape** first closes an open note popup (`closePopups`, on the way down so that it
  runs before pdf.js's own key handler), and only then reaches the side pane. That handler
  is on the scroll container, not the viewer, and counts only popups on screen: a file can
  have `/Open true` popups on pages drawn out of view, and Escape typed in the search
  field or the contents is theirs.
- **Strings.** pdf.js's own translator speaks English only. `localizer` in
  `pdfViewer.ts` stands in for it and fills the `data-l10n-id`s a viewer and the editor
  reach. The editor adds elements and changes their ids later, so a `MutationObserver`
  translates them too. A new pdf.js release may add ids: an untranslated control shows
  no label.
- **Destroying** is `handle.destroy()` (listeners and pages), then the loading task
  (`openPdf`'s `signal` or `destroy`). Both happen on every change of document.
- **Pages that arrive late.** Once the first page is drawn pdf.js asks for all the others, and
  closing the viewer does not take that back. `pagesUntilClosed` leaves those requests without an
  answer: otherwise pdf.js throws (the document is still open, as when switching to editing) or
  logs "Unable to get page" (the document was closed too).
- **Data files.** `scripts/sync_pdfjs.mjs` (predev and prebuild) copies `cmaps/`,
  `standard_fonts/`, `wasm/` (JBIG2, JPEG 2000, colour; not the QuickJS scripting engine),
  `iccs/` and the one note icon into `static/pdfjs/<version>/`; `pdfAssetsPath` in
  `pdfRender.ts` takes the version from the library, so a cached file of an older release
  never meets a newer worker. Without them scans come out blank and
  CJK text with no embedded font is unreadable. The app sends no `script-src` policy; if
  it ever does, the worker needs `'wasm-unsafe-eval'`.

## Editing

`src/lib/utils/pdfEditor.ts` sets up pdf.js's `AnnotationEditorUIManager`,
`pdfSave.ts` decides which files may be edited and posts the result,
`pdf/PdfEditBar.svelte` and the three `pdf/Pdf*Dialog.svelte` are the interface, and
`pdfDraft.svelte.ts` holds the version being edited. `FileArtifactView` passes `edit`
only for the newest stored version of a `.pdf` of the user's own chat. An attached PDF is
edited in the plain preview (`PreviewPane`): `UploadedFile` asks `GET …/pdf-edit`
whether it is still the newest version of its name (`ChatWindow` sets the context,
`pdfAttachment.ts`), and the save moves the pane to the file panel. An attachment opened while
its turn is still running is not stored yet (`base64` with `binary`): `UploadedFile` keeps hold of
that preview and, when the chip's file turns into a `hash` one, adds the attachment to it, only if
it is still the preview shown and the bytes on screen hash to the file's `sha256`; a status request
that fails is retried a few times while that holds. `PdfViewer`
takes an `edit` that arrives late without reading the document again. On a phone the pane is held
through the reload that ends the turn (`HELD_THROUGH_RELOAD` in `paneHistory.svelte.ts`).

The save notice names no version number: the pane shows it beside the notice, and the two count
differently (the server counts the attachment as version 1, the file panel lists saved files only).
It adds that the newer version is also kept when the answer has `supersededVersion`. One save per
user runs at a time: a second one is refused with 429 `save_running`. Signed (listed by
`getSignatures()`, or a filled `/ByteRange [0 b c d]`, the one rule of
`pdfSignature.ts` for page and server; an empty signature field is neither) and
encrypted files (also with only an owner password) stay read only. Save is `doc.saveDocument()`, posted to
`/conversation/<id>/pdf-edit`, which writes a new version, never over the old one.

Traps of the editor:

- **Nothing moves under the pen.** While the user is editing, nothing may move or resize the
  page area (`pdf-scroll`), except what they do outside a stroke (search, rotating or resizing
  the window, the keyboard). A row that appears at the first stroke pushes the page down and
  the stroke goes wrong. So the tool options row is always there, one line of a fixed height;
  messages float over the bottom of the page; a label that changes keeps its width (Save); and
  a version being edited stays on the pane (below). A card that comes while a pointer is down
  on the page takes no presses until it is up: pdf.js draws with the moves that reach the page,
  so the card would cut the stroke. The e2e spec watches the rectangles on every frame.
  The app-wide Needs-you bar is in the flow above the page, so while a PDF is held (`pdfDraft`)
  it floats over the chat instead, no wider than the chat and under the side pane.
- **What the patch needs.** `guardPdfEditorListeners` throws when a release no longer has the
  methods it patches; `pdfEditor.spec.ts` checks the shipped one.
- **Listeners on window and document.** pdf.js takes keys, copy, cut, paste, drag and
  drop wherever they happen and cancels them. `guardPdfEditorListeners` patches the
  manager's prototype (the listeners are bound in the constructor) so that each passes
  `cereaAllows`, which lets through only what concerns the viewer. A new release may
  bind more of them: check, and try typing, copy and undo in the message box.
- **The pdfjs clipboard.** A paste may carry `application/pdfjs` JSON whose image has a
  `bitmapUrl`, which pdf.js fetches, with the user's cookies. `unsafeEditorClipboard`
  refuses anything but a `data:image/` address. Text pasted or dropped into a text box
  is plain text only, and a drop there is refused.
- **Leaving a text box.** The toolbar's buttons do not take the focus (selected text must
  survive). With a box still being typed in, pdf.js focuses it again while finishing it
  and switches back to the text tool, so `setTool` moves the focus to the pane first.
- **Dirty state** is what differs in `annotationStorage.serializable`, plus a flag for a
  box or a drawing not yet committed. The storage is not a list of changes: pdf.js writes
  `false` for every sibling of a preselected radio button as it draws it, page by page. So
  a form field's entry counts only when it differs from the value in the file
  (`getAnnotations`, read as pages are drawn; in a radio group whose export values repeat,
  only the first button drawn is on). `saveDocument` does not reset it:
  `markSaved` does, to the state the caller says the saved bytes were made from. pdf.js sends
  every undo state with each `editingstateschanged`, so only a changed one is acted on.
- **Image copies.** Each reading of `serializable` `structuredClone`s the bitmap of every
  added image: close what is in `transfer`, and do not read it on every event (the viewer
  looks less often once it knows there are changes).
- **While a save is out** the editor is locked (`lock`): the pages are `inert`, the edit
  bar is disabled and pdf.js's window and document listeners get nothing. A save that
  comes back after the viewer moved on still lists its version. A save with no answer is
  given up after two minutes (`SAVE_TIMEOUT_MS`).
- **Dialogs and popups.** pdf.js expects the application to supply `signatureManager`,
  `commentManager` and `altTextManager`; with a `commentManager` given it draws no
  comment popups of its own. A dialog's close handler may run after it is gone.
- **Its own buttons** inside a page inherit the note's font through the app's reset, which
  pushes their icons out: the styles in `PdfViewer.svelte` set it. The comment button's
  icon variable is not defined by pdf.js's stylesheet, so the component sets it.
- **The held version.** A newer version arriving, or the registry rebuilding, must not
  reload a document being edited, changed or not. `PdfViewer` holds it (`pdfDraft`) for as
  long as it edits; `ArtifactPanel` lets go when the user opens or steps to another and there
  is nothing unsaved; a save lets go for the version it made. With unsaved changes the only
  way off is the side pane's guard (`artifactEditGuard`), and answering yes there reads the
  document again, also where the same file stays. Nothing that opens by itself takes the pane
  from an editor. `FileArtifactView`'s fetch depends only on primitive values of the version.
- **New pictures overlap.** pdf.js puts each new image and signature at the middle of the page's
  visible part. `separate` (`pdfEditor.ts`) moves one that shares its centre with another editor:
  images through a patch of `AnnotationEditorLayer.prototype.addUndoableEditor`, signatures after
  `addSignature`. The same patch leaves a new, empty signature out of the undo stack (pdf.js puts
  it there before its dialog answers, and a cancelled one stayed), and `getSignature` adds it once
  it has its picture. After an upgrade, check that both still run once the item has its size (the
  client spec "a new picture or signature" does). Items only in the file's annotation layer, not
  opened as editors, are not looked at.
- **A new picture or signature needs the page's editor layer**, which is drawn a moment after
  Edit or a save; pdf.js drops the request before that, so `create` (`pdfEditor.ts`) waits.
  It waits for states (the mode in place, the layer of the page in view), not for one event: pdf.js
  says nothing of a mode switch that a later one overtook. Only the last pick waits; another pick,
  another mode, a save, closing or a page the user turns to drops it.
- **Signatures** are never stored: `signatureManager` reports nothing saved.
- `getDocument` gets a copy of the caller's bytes; keep it that way.
