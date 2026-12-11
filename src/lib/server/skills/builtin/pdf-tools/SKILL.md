---
name: pdf-tools
description: >
  Work with an existing PDF: fill in a form (doc_outline and doc_edit), merge, split, rotate, reorder pages, extract text and metadata, encrypt or decrypt with pypdf. Not for creating a new PDF (pdf).
---

# PDF tools

An existing PDF changed or inspected: filling a form, merging, splitting, rotating, reordering, extracting text or
metadata, encrypting or decrypting. For **creating** a new PDF, use the `pdf` skill instead.

**A scanned or image-only PDF** has no text to extract: look at its pages with `look_doc`, only the ones you need.

## One rule for forms

**When `doc_edit` is in your tool list, form fields are filled ONLY with
`fill_form`, and text on a PDF is placed with `place_text`.** Do not use the
helper's `form_fields` or `fill_form`; the sandbox is only for what those tools cannot do. If the tools are not in your tool
list, read `references/fallback.md` (load_skill_file) and follow it instead.
Everything else in this skill (merge, split, rotate, reorder, text, metadata,
encryption) has no tool and is always done in the sandbox.

1. `doc_outline` on the PDF lists its pages (with their size in points and the text lines on them, each with its
   position) and, when it has a form, every field: its full `name`, `type`, `pages`, current `value`, what it
   accepts (`allowed`, or `options` with each `value` and `label`), `max_length`, `required` or `read_only` when
   set, and where it is: `rect` (`page`, `x`, `y`, `w`, `h` in PDF points, origin at the page's bottom left), a
   `label` (the text beside, or the column header above, or just above it) and, for fields lined up in rows and
   columns, `table: {id, row, col}` (the label is then the column header). Always call it first and use the field
   names exactly; never guess a field name.
2. **Match the user's data to the fields by label and position, never by the order of the names.** Generic names
   (`Testo104`, `Text12`) say nothing and are not in reading order: read `label`, `table` and `rect`, and when a
   form's fields have no label, look at the page with `look_doc` and compare the positions. When a match is
   ambiguous (two fields that could hold the same thing, a value that fits none of a list's options), ask the user
   before filling. Do not invent values the user did not give, and leave the other fields as they are.
   When asked to fill a form with test or dummy data, fill **one consistent case**: pick one of mutually exclusive
   options (such as "individual" or "company") and the section that goes with it, not every field, unless the user asks
   to exercise them all; say which branch you left empty.
3. `doc_edit` with one operation, `fill_form({values, flatten?})`:
   - text field: the text; checkbox: `true`, `false` or its on-state name (the
     name is not always "Yes"); radio group: one of its `allowed` names; list
     or combo box: an option's `value` or `label` (a list of them for a
     multi-select list);
   - every value is checked first, and a bad one is refused with what the field
     takes, so nothing is half-filled: read the message and correct it;
   - text is fitted to its box, in width and in height (down to 6 pt); `clipped` lists a value that still does not
     fit: shorten it or tell the user.
   - **Never flatten unless the user asks for it.** A flattened PDF is no longer a form. To see the values, use
     `look_doc`, which draws filled fields; flatten is never a way to look. When the user does ask, `flatten: true`
     saves a separate file, `<name>-flattened.pdf`, and the fillable file stays as it was (`flatten_in_place`
     only if the user asked to replace it).
   - The values are drawn as **vector text** (Helvetica), not an image: the file itself is sharp. macOS
     **Preview** shows filled fields soft until the field is clicked — a viewer quirk, not the file. If the
     filled file will be sent or printed and must look the same everywhere, offer the flattened copy; flatten
     only when the user takes the offer.
4. **After filling, look at the page with `look_doc`** (when it is offered) and check that every value is in its
   box and fully visible; fix what is not and fill again. Report what was filled, from the result: the fields set,
   the fields left empty (`skipped`), the **required fields still empty** (`required_missing`: tell the user), and
   any value that did not take (`not_taken`; say so, never claim it was filled). The file is a new version of the
   same name.
5. Text is limited to Western European characters (accents and the euro are
   fine); a value with other letters (Polish "Ł", Greek, Cyrillic) is refused
   with the characters named: tell the user, do not transliterate unasked.
6. If `doc_outline` says the PDF is an **XFA** form (Adobe LiveCycle) or is
   **signed** (`signed: true`: filling would invalidate the digital signature,
   and there is no way around it here), it cannot be filled: say so plainly and
   offer what can be done (the user can fill an XFA form in Adobe Acrobat, or a
   signed one in a copy made before signing).
7. If the PDF has **no form fields** (a scanned or printed form, or blanks that are only drawn lines), `fill_form`
   cannot fill it: say there are no fields and write with `doc_edit` `place_text({items: [{page, x, y, text, size?,
font?}]})`, one call with all the items, putting each value next to its label from the text lines in
   `doc_outline`. **Read `references/place-text.md` (load_skill_file) first**: positions, scans (`along`, `rotate`,
   `region`, `grid`), correcting misplaced text, rotated pages, and the sandbox overlay for what the tools cannot do.
   `fill_form` and `place_text` are always the first choice; check the result with `look_doc`.
8. **Never rebuild an official or third-party form as a substitute** (not with `doc_create`, not in the sandbox):
   a lookalike is not the form the user has to submit. If the original is damaged or lost, restore the earlier
   version (`doc_edit` with `version` set to a version that is still the original; `file_versions` in `doc_outline`
   lists them), or, if there is none, ask the user to attach the original again; do not recreate it.

## Setup

pypdf and reportlab are preinstalled on the server runner; in the browser runner install them first:

```python
import micropip
await micropip.install(["pypdf", "reportlab"])
```

## The bundled toolkit

Write the bundled script into the working directory and import it - every
function takes file paths and returns the output path:

```python
# after loading scripts/pdf_tools.py with load_skill_file, write it out, then:
import pdf_tools

pdf_tools.merge_pdfs(["a.pdf", "b.pdf"], "combined.pdf")
pdf_tools.split_pdf("combined.pdf", prefix="part")
pdf_tools.rotate_pages("in.pdf", 90, pages=[3, 4], out_path="rotated.pdf")
pdf_tools.reorder_pages("in.pdf", [2, 1, 3], out_path="reordered.pdf")
text = pdf_tools.extract_text("in.pdf")          # {page_number: text}
info = pdf_tools.read_metadata("in.pdf")
pdf_tools.encrypt_pdf("in.pdf", "secret", "locked.pdf")
pdf_tools.decrypt_pdf("locked.pdf", "secret", "open.pdf")
```

## What each operation does and doesn't do

- **Merge** keeps pages, bookmarks and form fields as they are; it does not
  renumber pages inside documents.
- **Split** writes one file per page with `part-1.pdf`, `part-2.pdf`, ...
- **Rotate** turns whole pages in 90 degree steps; it cannot rotate text within a
  page.
- **Extract text** works on text-layer PDFs. A scanned page returns little or
  no text - that is the file, not a bug; say so rather than inventing content.
- **Encrypt/decrypt** use RC4-128, because AES needs the `cryptography`
  package, which does not exist in this sandbox. Say this when the user
  asks for encryption; an AES-encrypted input PDF cannot be opened here.

## Rules

- `pdfplumber`, `pdftoppm`/Poppler, LibreOffice and image rendering do not exist here; pypdf is the tool for all of
  the above.
- Never alter content the user didn't ask to change; work page-structurally (merge, split, rotate, reorder) or on
  the named fields only. Verify by re-opening the output with pypdf and reporting page counts or extracted values.
