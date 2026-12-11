# PDF forms in the sandbox: fallback without the document tools

**Read this file only if `doc_edit` is NOT in your tool list.** If it is,
stop here: this is the in-sandbox method for deployments without the
document service, and it must not be mixed with the tools. (The overlay of step 7,
for what the tools cannot do, is separate and allowed.)

```python
listing = pdf_tools.form_fields("/mnt/data/form.pdf")     # always first
for f in listing["fields"]:
    print(f["name"], f["type"], f["pages"], f["value"], f.get("allowed") or f.get("options"))
report = pdf_tools.fill_form(
    "/mnt/data/form.pdf", {"full_name": "Ada", "agree": True}, "/mnt/output/form-filled.pdf"
)
```

- `form_fields` returns `{"has_form", "xfa", "fields", "note"?}`. Each field has
  `name`, `type` (text, checkbox, radio, list, combo, signature, button),
  `pages`, `value`, `allowed` (a checkbox: `True`, `False` and its on-state; a
  radio group: its options), `options` (list or combo box: `value` and
  `label`), `max_length`, `required`, `read_only`. Use the names exactly; ask the
  user about anything ambiguous; never guess.
- `fill_form(path, values, out_path, flatten=False)` fills every page. Values:
  text; `True`/`False` or the on-state name for a checkbox; one of `allowed`
  for a radio group; an option's value or label for a list or combo box.
  Every value is checked first: a bad one raises an error naming the field and
  what it takes, and nothing is written, so fix the value and call again.
- It returns a report read back from the written file: `filled`, `rejected`
  (did not take - say so), `skipped` (fields given no value),
  `required_missing`, `diff`. Report
  what was filled from it. `flatten=True` bakes the values in and removes the
  form.
- An XFA form (`xfa: True`), a signed PDF (`signed: True`) or a PDF with no
  fields (`has_form: False`) cannot be filled here either: say so. Text is
  limited to Western European characters.
