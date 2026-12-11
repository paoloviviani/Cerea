---
name: excel
description: >
  Create and edit Excel (.xlsx) workbooks with the doc_* tools: sheets, formulas, formats, tables, native charts and images; also analyse spreadsheet data in the sandbox. Use when the task involves creating, editing or analysing spreadsheet data.
---

# Spreadsheets

## One rule

**When `doc_create` is in your tool list, the `doc_*` tools are the ONLY way to create or edit an Excel workbook.** Do
not write Python to make or change one (no openpyxl, no `DataFrame.to_excel`), and do not mix the two ways. If the
tools are not in your tool list, read `references/fallback.md` (load_skill_file) and follow it instead. Analysing
data in the sandbox (pandas, plots for the chat) is a different job: see "Analysing the data". Document routing is
in your instructions; never ask which, and say once that plain data to look at can also be an Excel file on request.

## Creating a workbook

Call `doc_create` with `format: "xlsx"` and a `spec` of `sheets`; the spec for xlsx is appended to this skill, and
the service answers with what is allowed if something is off.

- **Cells:** `rows` writes a table of values from `start` (default A1); `cells` writes single cells with `value`,
  `formula`, `date`, `number_format`, `bold`, `italic`, `fill`, `color`, `align`, `wrap`. `header: true` styles the
  first row of `rows`. A string starting with `=` is a formula.
- **Layout:** `column_widths`, `freeze` (a cell such as `A2`), `autofilter`, `merge`, `tables` (a named table over a
  range whose first row is unique header text), `images` at a cell (files in the conversation, listed in the call's
  `images`; this is also how a chart the tool cannot draw gets in: make the picture in the sandbox under
  `/mnt/output/` and pass it as an image reference).
- **Charts:** `charts` with `chart_type`, `data_range` (first column categories, first row series names), an
  `anchor` cell, titles, and `render`: `"native"` (a real Excel chart that follows the data) or `"image"` (a PNG
  drawn from literal values, not formulas).
- **Look:** neutral built-in style; `theme` only for what the person asked. A workbook uploaded for its named
  styles is given as `theme.template`, and cells then take `style: "<named style>"`. A template with
  `{{placeholders}}` or named ranges is filled with `doc_create_from_template`.
- Sample content never carries the person's organisation or any real person unless they asked; use neutral
  invented names ("Acme", "Alex Doe").

### Formulas: honest about recalculation

The service writes formulas but never evaluates them; Excel computes them when the file opens.

- Use formulas for derived values instead of hardcoding results, so the file stays correct.
- Do NOT present a formula's result as if you computed it. If you need the number now, compute it from the data
  in the sandbox (pandas) and either write the value or report it in the chat, saying which is which. Never claim
  a cell "shows" a number you did not verify.
- Avoid dynamic array functions (`FILTER`, `XLOOKUP`, `SORT`, `SEQUENCE`) and volatile ones (`INDIRECT`,
  `OFFSET`) unless required; prefer cell references over magic numbers (`=H6*(1+$B$3)`); keep formulas simple, with
  helper cells for complex logic; guard against `#REF!`, `#DIV/0!`, `#VALUE!`, `#N/A` and `#NAME?`.
- Formulas that point outside the workbook are refused.

### Formatting

- Number and date formats that fit the data (dates as dates; percentages to one decimal; currencies with their
  format). Distinct header rows; fills and merges sparingly; column widths so nothing spills.
- Totals are simple sums of the cells above; leave whitespace between sections.
- With no style guidance: blue for inputs, black for formulas, green for links or imports, grey for constants,
  orange for review, light red for errors.

## Reading and editing

- `doc_outline` shows sheets, used ranges, tables, charts and images; `doc_read` reads a range with values and
  formulas.
- `doc_edit` applies typed operations, all or none: `set_cells` (values, formulas, dates, style copied from a cell
  with `style_from`), `clear_cells`, `add_sheet`, `insert_image`. Other sheets, charts and extensions stay
  untouched. Inserting or deleting rows and adding charts to an existing workbook are not available: say so rather
  than improvising.
- An edit is saved as a new version under the same name; the original stays. Preserve existing formatting. New
  formulas have no computed value until the file is opened in Excel.

## Analysing the data

- Read the data first and print its shape: header, row count, one sample row. Never invent rows.
- If the answer should be a spreadsheet, put the values you computed into `doc_create` as cell values (or
  formulas); do not write the file from Python. Cite sources as plain-text URLs, with a source column when each row
  is a separate item.

## Reporting

Read the result's outline (or diff) and verification report. Say what you could not check: computed formula
values and the exact visual layout. Describe only what the tools saved.
