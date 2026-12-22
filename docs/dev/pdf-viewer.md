# The PDF viewer

`src/lib/components/chat/PdfViewer.svelte` is the toolbar, `src/lib/utils/pdfViewer.ts`
sets up pdf.js's own viewer components (`PDFViewer`, `EventBus`, `PDFLinkService`,
`PDFFindController` from `pdfjs-dist/legacy/web/pdf_viewer.mjs`), and
`src/lib/utils/pdfRender.ts` loads the library and opens a document. The viewer never
changes a file: no scripting (no sandbox, no `PDFScriptingManager`), XFA off, the
annotation editor `DISABLE`d, and `AnnotationMode.ENABLE`, which draws form fields as
pictures of their values. `ENABLE_FORMS` or `ENABLE_STORAGE` make real inputs.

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
  nested. Tailwind's `box-sizing: border-box` has to be undone on `.page`, or the text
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
- **Zoom in the file.** `ignoreDestinationZoom` on the link service: a link or contents
  entry would otherwise set any zoom and end fit to width.
- **Escape** first closes an open note popup (`closePopups`, on the way down so that it
  runs before pdf.js's own key handler), and only then reaches the side pane. That handler
  is on the scroll container, not the viewer, and counts only popups on screen: a file can
  have `/Open true` popups on pages drawn out of view, and Escape typed in the search
  field or the contents is theirs.
- **Strings.** pdf.js's own translator speaks English only. `localizer` in
  `pdfViewer.ts` stands in for it and fills the few `data-l10n-id`s a viewer reaches
  (page name, note icon, note date). The editor has many more.
- **Destroying** is `handle.destroy()` (listeners and pages), then the loading task
  (`openPdf`'s `signal` or `destroy`). Both happen on every change of document.
- **Data files.** `scripts/sync_pdfjs.mjs` (predev and prebuild) copies `cmaps/`,
  `standard_fonts/`, `wasm/` (JBIG2, JPEG 2000, colour; not the QuickJS scripting engine),
  `iccs/` and the one note icon into `static/pdfjs/<version>/`; `pdfAssetsPath` in
  `pdfRender.ts` takes the version from the library, so a cached file of an older release
  never meets a newer worker. Without them scans come out blank and
  CJK text with no embedded font is unreadable. The app sends no `script-src` policy; if
  it ever does, the worker needs `'wasm-unsafe-eval'`.

## Adding editing (highlights, notes, drawing, signature, forms, saving)

- The handle exposes `doc`; `annotationEditorMode` and `annotationMode` are set in
  `createPdfViewer`. The editor also needs `annotationEditorUIManager` events on the
  `eventBus`, its toolbar strings, the editor images, and for signatures and alt text the
  dialog managers, which `pdf_viewer.mjs` expects the application to provide.
- Saving is `doc.saveDocument()` (with `ENABLE_STORAGE` for form values). It returns new
  bytes: write them as a new version of the file, never over it.
- `getDocument` gets a copy of the caller's bytes; keep it that way.
