---
name: powerpoint
description: >
  Create and edit PowerPoint (.pptx) files with the doc_* tools - slides built in real layouts and placeholders,
  native charts, tables and images, in the person's own uploaded template, or in a template designed for the
  occasion ("a fancy deck", "make it look great"). Use when the person names PowerPoint or .pptx, wants a deck to
  edit in PowerPoint, wants their own .pptx used as a template or built on, or asks to change or check a .pptx.
  A plain request for a deck or slides is the slides skill (a Markdown deck shown in the chat), not this.
---

# PowerPoint from layouts

**Core principle: fill real layouts and placeholders; never overlay text boxes on slides.** Text placed in a
layout's own placeholders inherits the master's branding; text laid over a slide ignores it. The tools work this way.

## One rule

**When `doc_create` is in your tool list, the `doc_*` tools are the ONLY way to create or edit a PowerPoint deck.**
Do not write Python to make or change one (no python-pptx, no bundled scripts such as `generate.py`, no zip
editing), and do not mix the two ways. If the tools are not in your tool list, jump to the last section,
"Fallback".

**Fancy decks need no question.** When the person asks for a "fancy", "great-looking", "eye-catching", "designed" or
"creative" deck, or "make it look good", "show off", "something special": design a **template** first, then build
the deck from it with `doc_create`. The sandbox makes only the template, with the bundled `make_template.py` (see
"Fancy decks: a template first"); the deck itself is still `doc_create`, so it stays a real, editable PowerPoint
file whose new slides match. Say in one line that you are designing a look for it. Never ask which way they want.

**Hand-drawn slides are the exception to the exception.** Draw slides one by one in the sandbox (the last section,
"Fallback") only when the design truly cannot be a template (free-placed one-off layouts, an infographic, a timeline
drawn from shapes, a picture-led page) or the person explicitly asks for free-form, hand-drawn or "draw each
slide". When they did not ask for it explicitly, **ask one short question first**, in plain words, with
`ask_user_question` (or in plain text if that tool is not in your tool list): "This design can't be a reusable
template. I can draw it slide by slide, but it will be harder to edit and new slides won't match. Go ahead?" Build
by hand only on a yes, say in one line that you are drawing it by hand, and never mix the two ways within one deck;
a later edit of a hand-built deck may use `doc_edit` normally. A plain deck request ("a deck about X") goes straight
to `doc_create` with its clean built-in look.

**Sample and placeholder content never carries real names.** Do not put the person's organisation, employer, clients
or any real person into example slides, sample text or a demo deck unless they asked for it; use neutral invented
names ("Acme", "Sample Co", "Alex Doe") or no name.

## When this skill applies

Follow the document rule in your instructions; never ask which. This skill is for a PowerPoint file the person
asked for by name ("PowerPoint", "pptx"), a deck "to edit in PowerPoint", their own template or an uploaded deck. A
plain "make me a deck" is a Markdown deck in the chat (the `slides` skill), which the person can turn into a
PowerPoint file with one press. If the `slides` skill is not listed, build the file here.

## Creating a deck

Call `doc_create` with `format: "pptx"` and a `spec` of `slides`. The full spec (every property) follows this skill's text under "The `doc_create` spec for pptx"; the
service checks the spec first and answers with what is allowed if something is off.

- **Titles:** every content slide needs its own `title` (the heading the audience reads, and what the outline
  shows). The deck-level `title` only names the file; it is not shown on any slide, and the result warns when
  slides have no title of their own. Read the result's `notes`.
- **Slides:** each has a `layout` (`title`, `title_content`, `section`, `two_content`, `title_only`, `blank`), a
  `title`, a `subtitle` (title and section slides), `body` blocks (paragraph, list, table, image, chart, quote,
  code), `body_right` for `two_content`, `notes` (speaker notes), and `images` and `charts` that are placed
  explicitly (a box in cm) or fitted to the body area (`fit: "placeholder"`). Without a `layout` the first slide
  without body is a title slide and the others use `title_content`.
- **Placement:** text blocks fill the layout's body placeholder; tables, images and charts share the body area (on
  the right when there is text too). A text-only slide stays in the placeholder, so it keeps the template's look.
- **Look:** neutral 16:9 built-in master; `theme` only for what the person asked (fonts from the spec's list,
  colours, accent, table style). **A template** (theirs, or one you designed): give the `.pptx` as `theme.template`;
  `layout` then names one of its layouts (an unknown name answers with the list), its size, master, theme colours
  and fonts are kept, charts and tables take its accent colours, and its own sample slides are not carried over. To fill a template that has `{{placeholders}}`, use `doc_create_from_template` (text
  boxes, placeholders and notes; a shape holding only a placeholder can become a picture).
- **Charts:** a chart block (bar, column, stacked, line, area, pie, doughnut, scatter) with `render: "native"`
  (editable in PowerPoint, the data stays in the chart) or `"image"` (a PNG). For a chart the tool cannot draw,
  make the picture in the sandbox, save it under `/mnt/output/` and pass it as an image reference.
- **Images:** files in the conversation (an attachment, or a picture saved under `/mnt/output/`), listed in the
  call's `images` and named the same way in the slide.
- **Backgrounds and shapes:** a slide (or `theme.slide_background`, for all) can have a `background`: a colour, a
  two-colour gradient, or a picture from the conversation (`fit: "cover"`, cropped, not stretched). `shapes` (up to
  40: rectangle, rounded rectangle, ellipse, line, arrow, chevron, text box; text from 8 pt) are placed in cm on the slide and must
  stay inside it, except that a decorative shape without text may bleed off an edge (negative `x_cm`/`y_cm`, at
  least 0.5 cm still showing) and text never does (a 422 names the shape that breaks this); they sit behind the title and body unless `layer: "front"`.
  Use them on `blank` or `title_only` slides for the odd designed page (cards, an infographic), set the text
  colour yourself when the background is dark (the result warns on low contrast), and never use shapes for ordinary
  text slides: those are a title and body.

### Designing the deck

- One idea per slide, and a title that states it (an assertion, not a topic label). About six short lines at most;
  split rather than shrink.
- Choose the form before the words: a sequence is an ordered list or a table of steps; a comparison is
  `two_content`; parallel items are a table or two columns; a number or trend is a chart; a quote is a quote block;
  a single statement is a title or section slide. Bullets are the last resort, not the default.
- Tables for genuinely tabular data only; no tables for process flows and no bullet lists for comparisons.
- Put the detail in speaker `notes`, not on the slide.

## Fancy decks: a template first

When the person wants a deck that looks designed, build the look as a **template**, then the deck from it. A
template is a `.pptx` with no slides: a master and layouts with real placeholders, a colour scheme and a font
scheme, a background (solid or gradient) and decorative shapes. Because the look lives in the master, new slides
in PowerPoint match, and the native charts and tables you write take the template's accent colours.

1. **Decide the design in a line or two:** the mood (dark or light), two to four accent colours that suit the
   subject, a heading and a body font from the spec's font list, a background (`solid`, `gradient` or `panel`) and
   a few motifs (`circles`, `corner`, `dots`, `stripe`, `bar`, `diagonal`). Not a generic palette: choose for the
   topic and the audience.
2. **Make the template in the sandbox with the bundled helper.** Load `scripts/make_template.py` with
   `load_skill_file` (skill `powerpoint`), write it into the working directory, and run it with `execute_code`
   (python-pptx and lxml only):

   ```python
   import make_template as mt   # after writing the file out
   report = mt.make_template({
       "name": "Aurora", "mode": "dark",
       "accents": ["2EC4B6", "FF9F1C"],              # 1 to 6; missing ones are derived
       "fonts": {"heading": "Georgia", "body": "Calibri"},
       "background": "gradient", "motifs": ["circles", "stripe"],
   }, "/mnt/output/aurora-template.pptx")
   print(report["layouts"], report["warnings"])
   ```

   It makes the layouts Title Slide, Section Header, Title and Content, Two Content, Title Only, Big Number
   (the figure in `body`, its caption in `body_right`) and Blank. A design with unreadable text raises an error that
   says which colour to change; a warning in the report is for you to fix too. You may customise the result with
   python-pptx (more layouts, other shapes) and check it with `mt.check_template(path)`.

3. **Build the deck with `doc_create`:** `theme: {template: "aurora-template.pptx"}`, each slide's `layout` one of
   those names, with a real `title`. Use a native chart for numbers, a table for tabular data, `Big Number` for one
   striking figure, `Section Header` between parts. Do not add the fonts or colours again in `theme`.
4. **Look at it once** (see Reporting), fix what is broken with `doc_edit`, and tell the person the file is a
   template-based deck: new slides added in PowerPoint will match it.

Offer to save or adjust the template ("the colours", "a different font") rather than rebuilding by hand.

## Building on the person's deck

A deck the person uploaded is the best starting point and covers most uses. Never re-create it from scratch.

- **Change it:** `doc_outline` first (slides, layouts, placeholders), then `doc_edit` (`replace_slide`, `add_slide`,
  set text, replace images). Everything you do not edit stays byte for byte.
- **A new deck in its style:** give the upload as `theme.template`. Its master, theme colours, fonts and layouts are
  used (by their own names; an unknown name answers with the list), and its own slides are not carried over (the
  result says so). Pick the layout that fits each slide by name, not a built-in one.
- Which one: keep their slides and change them, `doc_edit`; same look but different content, `theme.template`.
- Never rebuild an uploaded deck with the built-in look or in the sandbox: that loses their master, fonts and
  logos.

## Reading and editing a deck

- `doc_outline` shows slides (1-based), layouts, shapes with ids, placeholders, pictures and notes; `doc_read` gives
  a slide's paragraphs with runs and notes. Look before you edit.
- To fix or redesign one slide, use `doc_edit` `replace_slide` (`{slide, spec}`, one slide spec exactly as in
  `doc_create`; the deck's theme is read from the file) or `add_slide` (`{after, spec}`); do not re-create the deck.
  `theme.slide_numbers: true` numbers every slide but the first. Read the result's `notes`: fit warnings that
  name a slide are real (small labels in roomy boxes are not flagged).
- `doc_edit` applies typed operations, all or none: replace text (across runs, keeping formatting), set a
  placeholder's text, replace or insert images, duplicate, delete or reorder slides, set speaker notes. To add a
  slide, use `add_slide` (or duplicate a similar one and change its text). `update_shape` moves or resizes one shape
  by its id from `doc_outline`. Editing the data of an existing
  chart and changing masters or layouts are not available: say so (a chart can be put on a rebuilt slide with
  `replace_slide`), or recreate the deck with `doc_create` when the person wants a redesign of most of it.
- An edit is saved as a new version under the same name; the original stays. Layouts, masters and every part you did
  not edit stay as they were.

## Reporting

The result carries an outline of the slides written (or the diff of an edit) and a verification report: the file is
valid and reopens. **When `look_doc` is in your tool list, look at the deck once after creating or redesigning it,
and after an edit that changes layout (moved or resized shapes, a new slide, long text in a small box); fix what is
broken (text running out of its box, overlaps, an empty slide) and look again only at the slides you changed.** Not
after a small text edit. It is for you; the user already has a preview. Without it there is no renderer, so say
in one line what you checked and that the user should open the deck for the visual verdict. Don't make a PDF of it to preview or check it: the chat already shows the user a preview of the file. Make a PDF only when they ask for one. Describe only files the tools actually saved.

## Fallback: when the doc_* tools are not available, or for a custom design

**Read this section only if `doc_create` is NOT in your tool list, or the hand-drawn exception in "One rule"
applies** (the design cannot be a template and the person said yes to slide-by-slide drawing, or asked for it).
Otherwise stop reading here: everything below is the in-sandbox method, and it must not be mixed with the tools
within one deck. These instructions write Python inside the sandbox; the helper scripts are bundled with this skill.
(A fancy deck is not this: that is a template made with `make_template.py` and a deck from `doc_create`.)

**Design guidance for a hand-drawn deck:**

- Stay on a 16:9 slide, and keep every shape inside it: check the bounds with the bundled `validate.py`.
- One palette and one or two fonts across the deck, text at least 14 pt, and enough contrast against the
  background (dark on light or light on dark, never mid on mid).
- Save the deck under `/mnt/output/`.

### Setup

```python
import micropip
await micropip.install("python-pptx")
```

### The bundled scripts

Three scripts ship with this skill for building and checking decks (three more,
`pptx_edit.py`, `pptx_slides.py` and `pptx_verify.py`, edit supplied ones: see
Editing an existing deck). Load each with `load_skill_file` (skill
`powerpoint`), write it into the working directory, and import it — no
command line, every function takes paths:

- `scripts/generate.py` — outline → deck. Without a template it uses
  python-pptx's built-in one (standard layouts, real placeholders); with an
  attached `.pptx` it uses the person's own.
- `scripts/edit.py` — inventory an existing deck, retype paragraphs, reorder slides.
- `scripts/validate.py` — the quality gate: empty placeholders, estimated
  text overflow, off-slide shapes, unfilled picture slots.

```python
# after writing the scripts into the working directory (scratch; only
# files saved under /mnt/output/ are offered to the person):
import generate, validate

result = generate.generate("outline.md", "/mnt/output/deck.pptx")   # uses the bundled template
print(result["warnings"], result["picture_slots"])
report = validate.validate("/mnt/output/deck.pptx")
print(report["score"], report["errors"], report["warnings"])
```

### Mandatory workflow

1. **Produce an outline** with a `**Visual: type**` declaration on every
   content slide — see the format below and `references/rules/outline-format.md`.
2. **Generate**, then **read the validation report**: a deck is not done
   until the score is clean of errors and overflow warnings. Fix the outline
   (shorter lines, fewer bullets per block) and re-run — the generator is
   deterministic, so a fix is a regeneration, not a hand-edit.
3. **Report the score and the file path** — not just "done".

### Outline format

Slides are separated by `---`. Each slide:

```markdown
# Slide 2: Three outcomes

**Visual: column-3**

**Level-set the reader in one line.**

[Column 1: Discover]

- Stakeholder interviews
- Competitive audit

[Column 2: Define]

- Workshop facilitation
- Persona development

[Column 3: Deliver]

- Solution architecture
- Training & handover
```

Markers the parser knows:

| Element         | Marker                                                                             |
| --------------- | ---------------------------------------------------------------------------------- |
| Slide header    | `# Slide N: Label` (or plain `## Title`)                                           |
| Separator       | `---` — never inside slide content                                                 |
| Visual type     | `**Visual: type**`                                                                 |
| Layout override | `**Layout: layout-name**` (exact name in the template)                             |
| Column / card   | `[Column N: Header]`, `[Card N: Title]`                                            |
| Headline        | first `**bold**` line                                                              |
| Quote           | `> quoted text`                                                                    |
| Timeline entry  | `[Week 1] Kickoff`                                                                 |
| Table           | markdown `\| a \| b \|` rows                                                       |
| Image note      | `[Image: description]` / `[Background: description]`                               |
| Typography      | `{bold}…{/bold}`, `{italic}`, `{blue}`, `{question}`, `{signpost}LABEL{/signpost}` |

### Visual types — decide, don't default to bullets

| Type              | Use when                          |
| ----------------- | --------------------------------- |
| `process-N-phase` | sequential steps (N = 2–5)        |
| `comparison-N`    | side-by-side options (N = 2–5)    |
| `cards-N`         | discrete parallel items (N = 2–5) |
| `data-contrast`   | two opposing metrics              |
| `quote-hero`      | a powerful quote                  |
| `hero-statement`  | a single punchy statement only    |
| `table`           | genuinely tabular data            |
| `bullets`         | default, last resort              |

Decision order: sequence → comparison → parallel items → data contrast →
quote → table → hero → bullets. Full reference with length limits:
`references/rules/visual-types.md`. The engine auto-picks a layout whose
body placeholders match the block count, so an odd template still gets a
sensible slide; `**Layout: name**` forces an exact layout when you know it.

### Editing an existing deck

**Decision rule.** A new deck: `generate.py`. A deck the person supplied that
you must change: use the bundled editing helpers. **Never**
`Presentation(path)` + `save()` on a supplied file for edits: python-pptx
re-serialises every slide, layout and master, and its run API loses
formatting when text spans runs. (`edit.py` below is the older
paragraph-retype helper; prefer the helpers here for supplied decks.)

1. Load `scripts/pptx_edit.py`, `scripts/pptx_slides.py` and
   `scripts/pptx_verify.py` with `load_skill_file`, write them into the
   working directory, and import them.
2. `outline` first and report briefly what you found: slides (1-based),
   layouts, shapes with their ids, placeholders (type and idx), pictures,
   speaker notes.
3. Chain edits through scratch files in the working directory and save the
   final result under `/mnt/output/` (the only folder offered as downloads);
   never overwrite the original.
4. `verify` against the ORIGINAL, then tell the person what changed using
   its `text_diff`.

```python
import pptx_edit as pe, pptx_slides as ps, pptx_verify as pv   # written out first

src = "/mnt/data/board.pptx"
print(pv.outline_text(pe.outline(src)))
pe.replace_text(src, "s1.pptx", "2025", "2026")                       # keeps run formatting
pe.set_placeholder_text("s1.pptx", "s2.pptx", 1, "title", "Q3 review")
pe.replace_image("s2.pptx", "s3.pptx", 2, 7, "/mnt/data/logo.png")    # slide 2, shape id 7
ps.duplicate_slide("s3.pptx", "s4.pptx", 3)                           # the copy follows slide 3
ps.reorder("s4.pptx", "s5.pptx", [1, 3, 2, 4])                        # new order, as old numbers
ps.delete_slide("s5.pptx", "/mnt/output/board-updated.pptx", 5)
rep = pv.verify(src, "/mnt/output/board-updated.pptx")
print(rep["slides"], rep["added"], rep["removed"], "\n".join(rep["text_diff"]))
```

- `replace_text(find, replace, slides=None, notes=False)` covers text boxes,
  placeholders, tables and groups; a match may span runs and the replacement
  takes the first matched run's formatting.
- `set_placeholder_text(slide, "title" | "body" | idx, text)`: one paragraph
  per line (or a list), formatting of the first paragraph and run kept.
- `replace_image(slide, shape_id, image, fit="cover")`: PNG, JPEG or GIF;
  keeps size, position and effects; `cover` crops to the frame, `stretch`
  squeezes. Alt text is unchanged: update it if the picture's meaning changed.
- `duplicate_slide` copies layout, pictures and formatting (not speaker notes)
  and refuses slides with charts, SmartArt or embedded objects; `delete_slide`
  refuses when another slide links to it; `reorder` keeps section membership
  and refuses moves between sections.
- Layouts, masters, theme and every part you did not edit stay byte-identical.

Errors are all `PatchError` with a message saying what to do (unknown slide,
shape or placeholder: the message lists the real ones). A refused edit writes
no file. If `verify` raises, do not deliver that file; never fall back to
python-pptx `save()` on the supplied file or hand-edit the zip.

Not covered: charts and SmartArt content, animations, new layouts, notes
text edits other than `replace_text(notes=True)`. Say so rather than
improvising. After delivery tell the person what changed (the diff), and that
the check was structural, not a rendered view. Layout redesigns or changes
across more than ~30% of slides belong to regeneration.

Small paragraph retypes can still use `edit.py` (`edit.inventory`,
`edit.replace`, `edit.reorder`).

### Templates

- **Bundled**: `generate.py` carries the Inner Chapter template inside itself
  (`references/layouts.md` catalogs its layouts; the engine maps visual types
  onto it automatically).
- **A designed template**: for a fancy deck without the document tools, make the template with the bundled
  `scripts/make_template.py` (its docstring shows the call; it needs python-pptx and lxml) and pass the file as
  `template_path`; its layouts (Title Slide, Section Header, Title and Content, Two Content, Title Only, Big
  Number, Blank) are picked by `**Layout: name**`.
- **The person's own template**: they attach the `.pptx`; write it to the
  working directory and pass `template_path=generate("outline.md",
"/mnt/output/deck.pptx", template_path="their-template.pptx")`. Layout selection falls
  back to matching body-placeholder counts; `**Layout: name**` picks an exact
  layout — `edit.inventory` on the template shows what layouts exist.
  `references/rules/bring-your-own-template.md` describes the upstream
  one-time onboarding flow; in this sandbox, profiling means running
  `edit.inventory` on the template and reading the layout names.

### Anti-patterns (forbidden)

- Skipping the `**Visual:**` declaration — the parser's fallback may not match.
- Defaulting to bullets when a richer type fits — bullets are the last resort.
- `hero-statement` for 3+ items or multi-sentence content.
- Tables for process flows (use `process-N-phase`); bullet lists for
  comparisons (use `comparison-N`).
- Edit mode for layout changes, added/removed slides, or >30% churn — regenerate.
- Claiming success without a clean validation pass.

### Rules

- The deck is the deliverable: the file must exist when you finish —
  run generate() yourself rather than leaving a script for the person to
  run.
- There is no renderer here: validation is structural (placeholders, overflow
  estimate, geometry), and the person opens the deck for the visual verdict —
  say so once, briefly.
- Picture placeholders are left for real images: the person attaches them and
  they are inserted into the placeholder (`placeholder.insert_picture`),
  which keeps the template's crop and position.
- Report the validation score and path; never announce a deck you did not
  produce.
