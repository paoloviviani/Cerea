# Excel in the sandbox: fallback without the document tools

**Read this file only if `doc_create` is NOT in your tool list.** If it is, stop here: everything below
is the older in-sandbox method for deployments without the document service, and it must not be mixed with the
tools. These instructions write Python inside the browser sandbox; the helper scripts are bundled with this skill.

### Setup

openpyxl and pandas are preinstalled on the server runner; in the browser runner
install openpyxl before importing (pandas ships with that runtime):

```python
import micropip
await micropip.install("openpyxl")
import openpyxl
import pandas as pd
```

### Choosing the tool

- **openpyxl** for `.xlsx` structure: creating and editing workbooks, cell
  formatting, formulas, and native charts (`openpyxl.chart`).
- **pandas** for analysis: reading, filtering, aggregating, pivoting, and
  CSV/TSV workflows; write results back with `DataFrame.to_excel` or
  `to_csv` when the deliverable is the data, and with openpyxl when the
  deliverable is a formatted workbook.

The formula honesty rule (openpyxl never evaluates formulas), the number-format advice and the colour convention are
in SKILL.md and apply here too.

### Editing an existing workbook

A workbook the person attached is at `/mnt/data/<its filename>` in the
sandbox; one produced earlier in the conversation is in the working
directory.

**Decision rule.** A new workbook: openpyxl. A workbook the person supplied
that you must change: use the bundled `xlsx_patch` helper. **Never**
`openpyxl.load_workbook(...).save(...)` on a supplied file: openpyxl rebuilds
the package and silently drops what it does not model (conditional-formatting
and data-validation extensions, slicers, custom XML) from every sheet,
including sheets you never touched.

1. Inspect first (read-only): sheet names, used range, existing formulas,
   number formats. Report briefly what you found.
2. Load `scripts/xlsx_patch.py` with `load_skill_file`, write it into the
   working directory, and import it (same flow as the `pdf-tools` skill).
3. `patch_cells` into a NEW file in the working directory (the output folder
   the sandbox tells you to save deliverables in); never overwrite the
   original. One call per sheet.
4. `verify`, then reopen read-only and print the cells you set.

```python
import datetime, xlsx_patch as xp   # xlsx_patch.py written out first

rep = xp.patch_cells("/mnt/data/budget.xlsx", "budget-updated.xlsx", "Q3", {
    "B3": "Approved",                          # text
    "C3": 12.5,                                # number (bool works too)
    "D3": datetime.date(2026, 1, 31),          # date; the cell needs a date format
    "E3": xp.Formula("=C3*2"),                 # formula, no cached value
    "F3": None,                                # clear the value, keep the style
    "A40": xp.Cell("Total", style_from="A39"), # new cell styled like another
})
print(rep["cells_set"], rep["changed_parts"])
print(xp.verify("/mnt/data/budget.xlsx", "budget-updated.xlsx", "Q3"))
```

`xp.sheet_names(path)` lists `(name, part, state)`. Cells keep their existing
style unless you pass `Cell(..., style_from="A1")` or `style=<int>`. Strings
are stored inline (Excel converts them on its next save).

Errors, all `xlsx_patch.PatchError` with a message saying what to do:

- a cell inside a merged range other than its top-left: write to the top-left;
- the master cell of a shared or array formula: it would orphan the cells that
  depend on it, so write elsewhere or tell the person;
- unknown sheet (the message lists the real names), a chart sheet, a strict
  OOXML workbook, a sheet over 50 MB of XML, or an unsupported value type;
- `verify` failing: a part other than the target sheet changed, the zip is
  corrupt, or openpyxl cannot reopen the result. Do not deliver that file.

If a refusal blocks the edit, say so and ask; never hand-edit the zip (and
never build one by reusing `ZipInfo` objects from another archive).

Not covered: inserting or deleting rows or columns, adding sheets or styles,
extending a table or validation range, comments, rich text. Say so rather than
reaching for openpyxl load+save. After delivery, tell the person what changed,
that new formulas have no computed value until the file is opened in Excel,
and that the check was structural (not a rendered view).

Preserve existing formatting and style exactly; match styles for newly filled
cells that were previously blank. Never overwrite established formatting
unless the person explicitly asks for a redesign.

### Charts

Use openpyxl's native charts so the chart lives in the workbook:
`openpyxl.chart.BarChart`, `LineChart`, `PieChart`, `ScatterChart` — add data
ranges with `Reference`, set titles and axis titles, and add the chart to a
sheet with `ws.add_chart(chart, "H2")`. For exploratory plots of the data
itself (not embedded in the workbook), a matplotlib figure shown in the chat
is often the faster answer.

### Checking before delivery

For a new workbook, re-open the saved file with openpyxl and verify: sheet names, the dimensions
you intended, a sample of cell values and formulas as written, number formats
on key cells, and that charts exist where you added them. Say in one line
what you checked and what you could not (the computed formula values, and the
exact visual layout).

### Rules

- The workbook is the deliverable: the file must exist when you finish —
  run the code yourself or write one complete runnable block; a script the
  person still has to run is not the file.
- The app's Python cannot recalculate formulas and there is no spreadsheet
  renderer — say so once if it matters, then deliver the workbook.
- Deliverables are saved by a code block to `/mnt/output/<clear filename>`
  (e.g. `/mnt/output/report.xlsx`); only files under `/mnt/output/` are offered
  to the person as downloads. Scratch files elsewhere (the working directory,
  `/tmp`) are never shown, so keep round-trip or test copies there. Only
  describe files you actually produced.
- Iterate with the `execute_code` tool when you need to see a result — run,
  read, fix, run again.
