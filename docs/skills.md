# Skills

!!! info "For everyone"

    Saved ways of doing a task: the built-in ones, what each can and cannot do, and how to add your own.

A **skill** is a set of instructions the assistant follows when your request matches it. It is not a
program that runs by itself. The assistant sees one line per skill and loads the full text when needed.
To force one, write `@name` in your message, for example "@word a two-page report".

Add your own in **Resources → Skills**. **New skill** opens a template: a header with a `name` (lowercase
letters, digits and hyphens) and a one-line `description` the assistant uses to decide when it applies,
then the steps, up to 500 lines (the rest is cut). **Import a zip** takes a skill folder: `SKILL.md` at
the root, with any `scripts/`, `references/` and `assets/` beside it. Skills you add are yours only, and
one with the name of a built-in skill replaces it for you. Administrators can add skills everyone gets.

## The office skills

With the document service (on by default in the deploy kit, see [Office files](office.md)), the `word`,
`excel`, `powerpoint` and `pdf` skills create and edit files with document tools. Without it they run
[Python in your browser](pyodide.md), and the files come back as downloads.

| Skill              | What it is for                                           |
| ------------------ | -------------------------------------------------------- |
| `word`             | Word documents                                           |
| `excel`            | Workbooks with formulas and native charts                |
| `pdf`              | New PDF documents                                        |
| `pdf-tools`        | Merge, split, forms and encryption of existing PDFs      |
| `powerpoint`       | Decks you can edit                                       |
| `slides`           | Slides to present in the browser                         |
| `charts`           | Figures                                                  |
| `data-analysis`    | Profiling data and testing hypotheses                    |
| `business-writing` | Internal communications in the usual formats             |
| `themes`           | Colour and font themes for documents and decks           |
| `weather`          | Weather, forecasts and air quality, using a free service |

More built-ins shape data (`csv-shaping`, `json-shaping`, `report-writing`). The `cerea` skill answers
"what can you do?" and lists the tools available in your chat.

### word

Reports, letters, meeting notes, with real headings, tables and lists. The assistant can
[look at the pages](office.md#the-assistant-looking-at-a-file) only with a model that sees images, so
check spacing and page breaks yourself when layout matters. With the document service it also edits a Word file you supply, directly or as tracked changes
and comments. Footnote text, content controls and fields are not available.

### excel

Workbooks, analysis and charts (bar, column, stacked, line, area, pie, doughnut, scatter). It can edit a
workbook you supply (cells, formulas, new sheets, pictures), but not insert or delete rows or add
charts to an existing one. Formulas are real but are **not recalculated here**: their values appear
when you open the file. Numbers quoted in the chat were computed from your data.

### pdf

Reports with flowing text, tables with repeating headers, images, charts and a table of contents. Latin,
Greek and Cyrillic render; other scripts do not. Without the document service only ASCII renders
reliably.

### pdf-tools

Fill forms, merge, split, rotate, reorder pages, extract text and metadata, encrypt and decrypt. With
the document service, forms are filled with it ([Filling PDF forms](office.md#filling-pdf-forms)).
Encryption uses **RC4-128**, not AES, and the assistant says so if asked to encrypt.

### powerpoint

Decks built on real layouts, so your branding carries through: titles, body, speaker notes, native
charts, tables and images. Text is never below 14 pt, and crowded slides are split. Attach your own
`.pptx` to reuse its look; editing an existing deck changes only the slides and text you name. Slides can
have backgrounds and up to 30 shapes. For a fancy look ("make it look great") the assistant designs a
template and builds on it. Free-form hand-drawn slides are a last resort; it asks first. Adding charts
to an existing deck and editing chart data are not available. Open the deck to judge the result.

### slides

Writes [slides](artifacts.md#slides) you present in the browser: free design, speaker notes, formulas
and your organisation's brand if set. If it is unclear whether you want slides to present or a
PowerPoint file, the assistant asks. Saying "PowerPoint" or "pptx" goes to `powerpoint`.

### charts

Static PNG or SVG figures with honest axes, stated uncertainty and colour-blind-safe palettes. No
interactive charts.

### data-analysis

Profiles a dataset, then tests hypotheses: test chosen for the design, assumptions checked, effect
sizes and power. No causal claims from observational data, and no Bayesian methods.

### business-writing

Updates, newsletters, FAQ answers, status and leadership updates, incident reports. Every claim traces to
your chat or a computed result.

### themes

Ten colour-and-font themes, or one from your description, applied to a document, deck, chart or web
page. Fonts are named, not embedded, so the viewer's system may substitute them.

## Managing skills

- **Your skills** have an on/off switch in **Resources → Skills**. An imported zip holds up to 200
  files, 2 MB each and 8 MB in all.
- **Administrators** edit, turn off, delete or add skills for everyone under **Admin → Skills**. Updates
  never overwrite an edited skill.
- A skill from the product is labelled **Default**. If edited, it shows **Changed here** and updates are
  not installed for it; **A newer version came with this release** may appear. **Restore the shipped
  version** replaces it for everyone and keeps its on/off switch.
- `CHAT_SKILLS_DISABLED` (comma-separated names) turns skills off in the environment.
- A skill is instructions. Code it has the assistant run goes where any other code goes: your browser,
  or the [server sandbox](sandboxes.md) where an administrator turned that on.
