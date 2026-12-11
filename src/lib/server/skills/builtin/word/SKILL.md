---
name: word
description: >
  Create and edit Word (.docx) documents with the doc_* tools: reports, letters, memos, contracts, with real styles, tables, images and charts. Use when the person names Word or .docx, uploads a Word file to change, or needs tracked changes or a template.
---

# Word documents

## One rule

**When `doc_create` is in your tool list, the `doc_*` tools are the ONLY way to create or edit a Word document.** Do
not write Python to make or change one, and do not mix the two ways. If the tools are not in your tool list, read
`references/fallback.md` (load_skill_file) and follow it instead. Document routing is in your instructions; never
ask which, and say once that a document to read here can also be a Word file on request.

## Creating a document

Call `doc_create` with `format: "docx"` and a `spec`; the spec for docx is appended to this skill, and the service
answers with what is allowed if something is wrong.

- **Blocks:** heading (levels 1-6), paragraph (runs: bold, italic, underline, code, colour, link), list (nested
  through `children`), table (header row, widths, alignment, caption), image, chart, quote, code, toc, page_break.
  Prose can also be given as `markdown` (no HTML) instead of `blocks`.
- **Structure first:** a visible title is a heading block (`title` is only the file's property), then headed
  sections and short paragraphs; a table of contents and page breaks for long reports; `header` and `footer` with
  `{page}` and `{pages}`; `page` for size, orientation and margins; `language` for the text's language.
- **Look:** the built-in style is neutral and complete. Set `theme` only for what the person asked: fonts from the
  spec's list, `colors` and `accent` as hex, sizes, spacing, `table_style`. Never promise a look the theme cannot
  express.
- **Their template:** a Word file whose look they want goes in as `theme.template` (styles, headers, footers and
  page setup come from it). To fill a template with `{{placeholders}}`, use `doc_create_from_template` (body,
  tables, headers and footers; a paragraph holding only a placeholder can become an image).
- **Images:** name files in the conversation (an attachment, or a picture saved under `/mnt/output/`) in the call's
  `images` list and use the same names in image blocks.
- **Charts:** a chart block with `render: "native"` (editable in Word) or `"image"`; the result says if a native
  chart fell back to an image. For a chart the tool cannot draw, make the picture in the sandbox, save it under
  `/mnt/output/` and pass it as an image reference.
- ASCII hyphens only (no U+2011 or other Unicode dashes). Citations must be readable text, never tool tokens.
- Sample content never carries the person's organisation or any real person unless they asked; use neutral
  invented names ("Acme", "Alex Doe").

## Reading and editing

- `doc_outline` shows the structure with stable ids (`p1...`, `t1...`, images, headers, placeholders); `doc_read`
  gives exact content with run formatting.
- `doc_edit` applies typed operations, all or none: replace text (across runs, keeping formatting), fill
  `{{placeholders}}`, set, insert or delete paragraphs, set table cells, add table rows, insert or replace images.
  Edit **directly** unless the user asks for suggestions, tracked changes, a redline or a review: then
  `track_changes: true` (credited to "Cerea assistant"; never for a contract just because it is formal).
  `add_comment` puts a comment on a paragraph, on exact text (`find`) or on a table cell. When they tell you to
  accept or reject your suggestions, use `accept_tracked_changes` or `reject_tracked_changes`. Picture swaps
  (`replace_image`) cannot be tracked; say so and offer to edit directly.
- An edit is saved as a new version under the same name; the original stays.
- If an operation fails, the message names what exists (ids, styles); fix the call, do not work around it. Say
  plainly what an operation cannot do (footnote text, content controls, fields).
- Never rebuild a whole document to change a part of it unless they asked for a redesign.

## Reporting

Read the result's outline (or diff) and verification report. Check layout with `look_doc` as its description says.
Describe only what the tools saved; make a PDF only when asked.
