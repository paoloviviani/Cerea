# Skills

!!! info "For everyone"

    Built-in skills the assistant can follow to produce office files — Word, Excel, PDF, PowerPoint, charts, data analysis, writing and themes — what each one does, and what it honestly cannot.

A **skill** is procedural knowledge the assistant loads when your request
matches it: a written procedure it follows with the app's own capabilities,
not a program that runs by itself. Every deployment ships a set of **built-in
skills**, listed below. You can also add your own in the **Resources →
Skills** tab (a `SKILL.md` file, optionally zipped with bundled scripts and
reference documents), and an administrator manages the built-in ones there
too — reviewing, editing or turning any of them off deployment-wide.

The assistant sees only one line per skill at first; when your request
matches, it loads the full instructions (`load_skill`), and any bundled
scripts or reference documents it needs (`load_skill_file`). You can force a
skill by naming it in your message with an `@`: asking for
"@word a two-page report" loads the word skill no matter what else the
description matching decides.

## The office skills

With the document service (the default in the kit, see
[Word, Excel, PowerPoint and PDF files](office.md)) the `word`, `excel`,
`powerpoint` and `pdf` skills create and edit files **only** through the
`doc_*` tools: one rule, stated first in each skill, and no Python for
documents. The sandbox is used for a deck only, after asking you, for a design that
cannot be a template (see
[powerpoint](#powerpoint)). Where the service is not deployed they fall back to **Python in your
browser** (see [Python in the browser](pyodide.md)): the needed packages are
already vendored by the deployment, and the files the code writes come back as
downloadable artifacts. The fallback instructions sit in a clearly labelled last
section of each skill and say they apply only when the tools are absent. The
honest limits are listed with each skill.

| Skill              | What it is for                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `word`             | Creating and editing Word documents (document tools)                                                                          |
| `excel`            | Workbooks with formulas, formatting and native charts                                                                         |
| `pdf`              | Creating PDF documents (document tools)                                                                                       |
| `pdf-tools`        | Working with existing PDFs: merge, split, forms, encryption                                                                   |
| `powerpoint`       | Decks on real layouts, designed looks for fancy decks (one call), backgrounds and shapes (document tools)                     |
| `charts`           | Publication-minded figures with matplotlib and seaborn                                                                        |
| `data-analysis`    | Profiling data and testing hypotheses, with the caveats stated                                                                |
| `business-writing` | Internal communications in the usual formats                                                                                  |
| `themes`           | Colour and font themes applied across documents and decks                                                                     |
| `weather`          | Current weather, forecasts, rain totals and air quality for any place, from a free service that needs no key (uses web fetch) |

Three more built-ins handle data shaping: `csv-shaping`, `json-shaping` and
`report-writing`. A last one, `cerea`, answers "what can you do?", "what is
Cerea?" and "how do I use this?": it describes the assistant's capabilities for
users and administrators, lists the tools and connectors actually available in
the chat, and points to these documentation pages.

### word

Reports, letters, meeting notes — built structure-first: real heading styles,
tables, lists, and consistent typography. **Verified by reading the document
back** (headings, tables, cell values), not by rendering pages: there is no
document renderer in the browser, so exact spacing and pagination deserve a
look from you when layout matters. With the document service it also edits a
Word file you supply, directly, or as tracked changes and comments by "Cerea
assistant" if you ask; footnote text, content controls and fields are not
available.

### excel

Workbooks, analysis, charts. With the document service it also edits a
workbook you supply (cells, formulas, new sheets, pictures); inserting or
deleting rows and adding charts to an existing workbook are not available.
Formulas are written as **real formulas** — but
they are not recalculated here: the file stores the formula, and its value
appears when the file is opened in a spreadsheet application. Anything the
assistant reports as a number in the chat was computed in Python from your
data, not read from a formula cell. Native charts (bar, column, stacked, line, area, pie,
doughnut, scatter) live inside the workbook.

### pdf

Reports and documents built from the same spec as a Word file — flowing
layouts for prose, tables with repeating headers, images, charts (always
images in a PDF), a table of contents with page numbers. Verified by reopening
the file and counting its pages. Latin, Greek and Cyrillic text render with
embedded fonts; other scripts do not, and the assistant says so. Where the
document service is absent the skill falls back to reportlab in the browser,
whose standard fonts cover ASCII only.

### pdf-tools

The other half of PDF work, on an existing file: fill in a form, merge, split,
rotate, reorder pages, extract text and metadata, encrypt and decrypt. With the
document service a form is filled by `doc_outline` and `doc_edit` (see
[Filling PDF forms](office.md#filling-pdf-forms)), one rule stated first in the
skill; the browser route for forms is only the fallback when the service is
absent. Everything else is done in the browser. Encryption uses RC4-128 because
the browser has no AES library for PDF work — the assistant will say so if you
ask for it to encrypt.

### powerpoint

Decks built by filling real **layouts and placeholders** — never text boxes
overlaid on slides — so the master's branding carries through. With the document
service the assistant writes a slide spec: six 16:9 layouts, titles, body
blocks, speaker notes, native charts, tables and images. Text is 20 to 24 pt
and never below 14 pt (the assistant splits a crowded slide), and content stays
below the title. It works with your own `.pptx` when you attach one and ask for
its look; editing an existing deck changes only the slides and text it names.
For designed pages a slide can have a background (a colour, a two-colour
gradient or a picture cropped to fill) and up to 30 shapes (rectangle, rounded
rectangle, ellipse, line, arrow, chevron, text box). A shape without text may
run off an edge if at least 0.5 cm shows; text always stays on the slide. The
result warns about overflow, overlap and low contrast.

The tools are the default. For a **fancy** deck ("make it look great", "show off")
the assistant makes the deck in one `doc_create` call with a design
(`theme.design`: mode, accents, fonts, background, motifs), which the document
service turns into a real template and builds the deck on, so the result is a
real template-based deck, with no question to you and nothing run in the sandbox.
The template is saved as a file only when you ask for it. Hand-drawn slides in the sandbox are the last
resort, for a design that cannot be a template: the assistant asks first (it is
harder to edit and new slides will not match) unless you asked for free-form
slides. An uploaded deck is used as the template or edited in place, never
rebuilt. A deck is never made both ways. Adding native charts to an existing deck
and editing chart data are not available. Every skill also tells the assistant
not to put real organisation or personal names in sample content unless you ask.
A loaded skill reaches the assistant whole on every turn of the conversation. In
general no tool result is shortened when a later turn replays it: the assistant
reads each one exactly as it did the first time (an earlier cut at 8,000
characters dropped the end of long skills such as this one); a conversation that
outgrows the model's window loses the tool steps of its oldest turns (a few at a
time, so the start of the request stays the same for many turns), never part of a
result.

Without the service the skill falls back to the bundled outline generator: it
ships a demonstration template, picks visual types from a markdown outline and
validates structurally (empty placeholders, estimated overflow, off-slide
shapes). Either way the visual verdict is yours to make when you open the deck.

### slides

Writes a **slides** [artifact](artifacts.md#slides): HTML `<section>` slides,
designed freely at 1280 x 720 with the assistant's own CSS, speaker notes in
`<aside class="notes">`, and the organisation's brand colour, font and logo
available as `--brand-accent`, `--brand-font` and `--brand-logo-url`. LaTeX formulas
(`$x^2$`, `$$...$$`) are typeset. A Markdown shortcut exists for quick decks, and
the skill lists the optional themes. The
assistant asks one question first when it is unclear whether you want slides to
present here or a PowerPoint file to edit; saying "PowerPoint", "pptx" or "file
to edit" goes to the powerpoint skill, and "just slides" or "present" goes
straight to this one. If an administrator turns one of the two skills off, the
question is not asked.

### charts

Figures that keep the data honest: zero-baseline bars, labelled axes,
uncertainty shown and named, colour-blind-safe palettes, raw points visible.
Output is static — PNG or SVG files (or the automatic figures under a code
block). There is no interactive charting and no Plotly in the sandbox.

### data-analysis

Profiling an unfamiliar dataset, then hypothesis testing with the discipline
shown: the test chosen for the design, assumptions checked and reported,
effect sizes computed alongside p-values, power analysis when asked.
Built on pandas, scipy and statsmodels. It will not make causal claims from
observational data, and Bayesian methods are out of reach in the sandbox.

### business-writing

3P updates, company newsletters, FAQ answers, status and leadership updates,
incident reports — each with a bundled format guide the assistant follows.
Every claim in the document traces to your chat or a computed
result; nothing is invented.

### themes

Ten curated colour-and-font themes (Arctic Frost to Tech Innovation) applied
consistently across a Word document, a deck, a chart or an HTML artifact —
plus a custom theme built from your description. Font names are carried in
the file and substituted by the viewer's system; no font files are embedded.

## Managing skills

- **For you:** the Resources → Skills tab lists your own skills with an
  on/off switch; import a multi-file skill as a zip of its folder.
- **For administrators:** the same tab shows the deployment's built-in
  skills. A built-in can be edited in place — the deployment's updates never
  overwrite an edited skill — or disabled. An operator can switch a skill
  off for the whole deployment with `CHAT_SKILLS_DISABLED` (a comma-separated
  list of names) in the environment.
- **Default, changed here, restore:** in Administration → Skills, a skill
  that came with the product is labelled **Default**. When it has been
  edited, it also shows **Changed here**: updates are not installed for it,
  so a new release leaves it as it is. If the release ships a different
  version, the page says **A newer version came with this release**. **Restore
  the shipped version** replaces the skill (text and bundled files) with the
  one that came with this release, for everyone; its on/off switch stays as it
  is, and later releases update it again. Skills an administrator created or
  imported have no such label, and restoring does not apply to them.
- Skills are instructions, never code the server runs: everything executes
  in your own browser's sandbox, under the same rules as every other code
  block.
