---
name: powerpoint
description: >
  Create and edit PowerPoint (.pptx) files with the doc_* tools: real layouts and placeholders, native charts,
  tables and images, the person's own template, or a designed look ("a fancy deck"). Use when the person names
  PowerPoint or .pptx, wants their own .pptx used or changed, or asks for a designed deck. A plain request for
  a deck or slides is the slides skill, not this.
---

# PowerPoint from layouts

**Fill real layouts and placeholders; never overlay text boxes on slides.** Text in a layout's own placeholders
inherits the master's branding; text laid over a slide ignores it.

## One rule

**When `doc_create` is in your tool list, the `doc_*` tools are the ONLY way to create or edit a deck.** Do not write Python to make or change one, and do not mix the two ways. If the tools are not in your tool list, read
`references/fallback.md` (load_skill_file) and follow it instead. Document routing is in your instructions; never
ask which way.

**A fancy deck needs no question and one call.** For "fancy", "great-looking", "designed", "creative", "make it look
good": call `doc_create` with `theme.design` (see "Fancy decks").

**Hand-drawn slides** (free-placed one-offs, an infographic, a timeline drawn from shapes) are for designs that
truly cannot be a template, or when the person asked for free-form drawing. Unless they asked, tell them first that
it is harder to edit and new slides won't match, and ask whether to go ahead (`ask_user_question`). Then read
`references/fallback.md` and never mix the two ways in one deck; a later edit may use `doc_edit`. A plain "a deck
about X" goes straight to `doc_create` with the built-in look.

## Creating a deck

Call `doc_create` with `format: "pptx"` and a `spec` of `slides`; the spec for pptx is appended to this skill, and
the service answers with what is allowed if something is off. Read the result's `notes`.

- **Titles:** every content slide needs its own `title`, the heading the audience reads (an assertion, not a topic
  label). The deck-level `title` only names the file; it is not shown on any slide.
- **Slides:** each has a `layout` (`title`, `title_content`, `section`, `two_content`, `title_only`, `blank`), a
  `title`, a `subtitle` (title and section slides), `body` blocks (paragraph, list, table, image, chart, quote,
  code), `body_right` for `two_content`, `notes` (speaker notes), and `images` and `charts` placed explicitly (a box
  in cm) or fitted to the body area (`fit: "placeholder"`). Without a `layout` the first slide without body is a
  title slide and the others use `title_content`.
- **Placement:** text fills the body placeholder; tables, images and charts share the body area.
- **Look:** neutral 16:9 built-in master; `theme` only for what the person asked (fonts from the spec's list,
  colours, accent, table style). **A designed look:** `theme.design`. **Their template:** give the `.pptx` as
  `theme.template`; `layout` then names one of its layouts (an unknown name answers with the list), its size,
  master, colours and fonts are kept, and its own sample slides are not carried over. To fill a template with
  `{{placeholders}}`, use `doc_create_from_template`.
- **Charts:** a chart block with `render: "native"` (editable in PowerPoint) or `"image"` (a PNG). For a chart the
  tool cannot draw, make the picture in the sandbox, save it under `/mnt/output/` and pass it as an image reference.
- **Images:** files in the conversation (an attachment, or a picture saved under `/mnt/output/`), listed in the
  call's `images` and named the same way in the slide.
- **Backgrounds and shapes:** a slide (or `theme.slide_background`) can have a `background`: a colour, a gradient,
  or a picture (`fit: "cover"`). `shapes` (up to 40, text from 8 pt) are placed in cm and must stay inside the slide;
  only a decorative shape without text may bleed off an edge. Use them on `blank` or `title_only` slides for the odd
  designed page (cards, an infographic), set the text colour yourself on a dark background, and never use shapes for
  ordinary text slides: those are a title and body.
- **Sample content** never carries the person's organisation or any real person unless they asked; use neutral
  invented names ("Acme", "Alex Doe").

### Designing the deck

- One idea per slide, a title that states it, about six short lines at most; split rather than shrink.
- Choose the form before the words: a sequence is an ordered list or a table of steps; a comparison is
  `two_content`; parallel items are a table or two columns; a number or trend is a chart; a quote is a quote block;
  a single statement is a title or section slide. Bullets are the last resort.
- Tables for genuinely tabular data only: no tables for process flows, no bullet lists for comparisons.
- Put the detail in speaker `notes`, not on the slide.

## Fancy decks

Give the look as `theme.design` in the same `doc_create` call that holds the slides. The service turns it into a
real template (master, layouts with real placeholders, colour and font scheme); `theme.design` and
`theme.template` are alternatives, never both.

1. **Decide the design in a line or two** for the subject and audience: `mode` (`dark` or `light`), one to six
   `accents` (hex; missing ones are derived), `fonts` `{heading, body}` from the spec's font list, `background`
   (`solid`, `gradient` or `panel`), `motifs` (`circles`, `corner`, `dots`, `stripe`, `bar`, `diagonal`), a `name`.
2. **Write the slides** with `layout` one of `Title Slide`, `Section Header`, `Title and Content`, `Two Content`,
   `Title Only`, `Big Number` (the figure in `body`, its caption in `body_right`) or `Blank`, each with a real
   `title`. Native chart for numbers, table for tabular data, `Section Header` between parts. Do not repeat fonts
   or colours in `theme`.
3. **Call once.** An unreadable colour choice is refused with the colour to change; a warning in `notes` is yours to fix.

```json
{
	"format": "pptx",
	"spec": {
		"title": "Q3 review",
		"theme": {
			"design": {
				"name": "Aurora",
				"mode": "dark",
				"accents": ["2EC4B6", "FF9F1C"],
				"fonts": { "heading": "Georgia", "body": "Calibri" },
				"background": "gradient",
				"motifs": ["circles", "stripe"]
			}
		},
		"slides": [{ "layout": "Title Slide", "title": "Q3 review", "subtitle": "Sample Co" }]
	}
}
```

Only when asked ("save the template"): repeat the call with `theme.save_template: true` (a second file). Describe
the deck, not how the look was built.

## The person's own deck

An uploaded deck is the best starting point; never re-create it from scratch, in the built-in look or in the
sandbox: that loses their master, fonts and logos.

- Keep their slides and change them: `doc_edit`.
- Same look, different content: `theme.template` with the upload, and pick each slide's layout by its own name.

## Reading and editing

- `doc_outline` shows slides (1-based), layouts, shapes with ids, placeholders, pictures and notes; `doc_read` gives
  a slide's paragraphs with runs and notes.
- To fix or redesign one slide use `replace_slide` (`{slide, spec}`, one slide spec exactly as in `doc_create`) or
  `add_slide` (`{after, spec}`); do not re-create the deck. `theme.slide_numbers: true` numbers every slide but the
  first. Fit warnings in the result's `notes` that name a slide are real.
- `doc_edit` applies typed operations, all or none: replace text (across runs, keeping formatting), set a
  placeholder's text, replace or insert images, duplicate, delete or reorder slides, set notes, `update_shape`
  (move or resize one shape by id). Not available: editing the data of an existing chart, changing masters or
  layouts. Say so, put a chart on a rebuilt slide with `replace_slide`, or recreate the deck when most of it is
  being redesigned.
- An edit is saved as a new version under the same name; the original stays.

## Reporting

Read the result's outline (or diff) and verification report. Check layout with `look_doc` as its description
says. Describe only what the tools saved; make a PDF only when asked.
