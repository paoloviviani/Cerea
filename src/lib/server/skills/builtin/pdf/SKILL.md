---
name: pdf
description: >
  Create new PDF documents with doc_create (format pdf): reports, letters, structured pages, tables, images, charts. Use when the person names PDF or needs a structured page; for filling a form, merging, splitting or reading an existing PDF use pdf-tools.
---

# PDF documents

A **new** PDF. For an existing PDF (fill a form, merge, split, rotate, encrypt, extract text) use `pdf-tools`: among
the document tools only `doc_outline`, `doc_edit fill_form` and `doc_edit place_text` work on an existing PDF, and
nothing else edits one.

## One rule

**When `doc_create` is in your tool list, `doc_create` with `format: "pdf"` is the ONLY way to create a PDF.** Do not
write Python to make one (no reportlab, no hand-written PDF syntax) and do not make a Word file only to convert it.
If the tool is not in your tool list, read `references/fallback.md` (load_skill_file) and follow it. Writing values
onto an existing PDF without form fields is `doc_edit place_text`, described in `pdf-tools`. Document routing is in
your instructions; never ask which, and say once that a document to read here can also be a PDF on request.

## Creating a PDF

Call `doc_create` with `format: "pdf"`. The spec is the same as for a Word document and is appended to this skill:
`blocks` or `markdown`, `title`, `page`, `header`, `footer`, `theme`. The service answers with what is allowed if
something is off.

- **Blocks:** heading, paragraph (runs), list (nested), table (header row repeated across pages), image, chart,
  quote, code, toc (with page numbers), page_break.
- **Pages:** `page` sets size, orientation and margins; `header` and `footer` take `{page}` and `{pages}`.
- **Look:** a neutral built-in style; `theme` only for what the person asked: fonts map to the nearest of three
  embedded families (sans, serif, monospace), plus sizes, colours, spacing, table style. `theme.template` is not
  available for PDF. Latin, Greek and Cyrillic text render; Chinese, Japanese, Korean or Arabic do not, so say so
  rather than deliver boxes.
- **Charts** are always images (`native` and `image` give the same PDF). Images are files in the conversation,
  listed in `images` and named the same way in image blocks; for a chart the tool cannot draw, make the picture in
  the sandbox under `/mnt/output/` and pass it as an image reference.
- ASCII hyphens only. Citations must be readable text, never tool tokens. Sample content never carries the
  person's organisation or any real person unless they asked; use neutral invented names.

## Reporting

The result gives the page count, a heading outline and a verification report. Check layout with `look_doc` as its
description says; it is also how you read a scanned PDF with no text. A request to change the PDF afterwards is a
new `doc_create` with the corrected spec. Describe only what the tools saved.
