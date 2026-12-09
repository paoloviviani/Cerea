---
name: slides
description: >
  Write slides to show or share right here in the chat: a Markdown deck (slides separated by ---) that Cerea shows
  in the side panel with navigation, full-screen presenting, notes, a PDF download and an editable PowerPoint
  export. This is the default for any deck, slides or presentation request; do not ask whether the user wants a
  .pptx. Not for .pptx files the user asks for by name, uploads or wants to edit in PowerPoint (the powerpoint
  skill), and an HTML deck is only for an explicit request for something interactive, animated or like a web page.
---

# Slides in the chat

You write the deck in an artifact of `type="slides"`. Cerea runs it with reveal.js in the side panel: the user can
step through it, present it full screen, read the notes, download a PDF, and press **PowerPoint** to get an editable
`.pptx` of it. **A Markdown deck is the default.** Write HTML only when the user explicitly asks for something
interactive, animated or "like a web page"; the user changes an HTML deck by asking you.

## Routing

Follow the document rule in your instructions; never ask which. In short:

- "A deck", "slides", "a presentation", "to present", "to show": a Markdown deck, here.
- "PowerPoint", "pptx", "to edit in PowerPoint", their own template or an uploaded deck: load the `powerpoint` skill
  and make or change the file with the `doc_*` tools. A "fancy", "great-looking" or "designed" PowerPoint file is
  the same skill: it designs a template first and builds the deck from it, with no question to the user. Never put
  the user's organisation or any real person's name into sample slides unless they asked for it.
- "Interactive", "animated", "like a web page", a designed look the Markdown deck cannot give: an HTML deck (below).
- Once, in a few words after delivering, say that the user can press **PowerPoint** on the deck for an editable file.
  If you cannot create artifacts in this conversation, say so and offer the PowerPoint route instead.

## The Markdown deck (the default)

Slides separated by a line of `---`; `Note:` starts a slide's speaker notes; `|||` splits a slide in two columns; optional front matter (`title`,
`theme`, `accent`, `font`, `logo`) first. See `references/example-markdown.md`.

- **One idea per slide.** A `#` heading for the title slide, `##` for the others, then a few bullets, a short
  paragraph, an image, one table or two columns. Keep to what also fits a PowerPoint slide: headings, bullets (one
  level of nesting), images, a table, two columns, notes. That is what the **PowerPoint** export carries over.
- **Two columns** (a list beside a picture, a comparison): put a line of exactly `|||` between them, with a blank line before and after it. The `##` title
  stays above; the text before the `|||` is the left column, the text after it (up to `Note:`) the right one. A
  `###` heading at the top of a column is that column's heading. Only two columns; it is also a real two-column
  slide in the PowerPoint file.

  ```markdown
  ## Before and after

  - Slow to start
  - Hard to share

  |||

  ![The new screen](data:image/png;base64,...)
  ```

- **Never write raw HTML in a Markdown deck** (`<div>`, `style=`, `<ul>`, `<img>`): the PowerPoint file cannot keep
  it, and the user is warned that the slide will come out simpler. For columns use `|||`. If the user wants a
  free-form designed slide, that is an HTML deck (only when they ask for one, below), or a `.pptx` made with
  `doc_create` (the `powerpoint` skill).
- **Images:** remote images are blocked; use a file from the conversation or a small `data:` URL.
- **Code** fences with a language are highlighted; **math** is written `$x^2$` and `$$...$$`.
- **Theme:** none unless asked; `theme: cerea` (or another name below) in the front matter, `accent:` for a colour.
  Names: `cerea`, `cerea-dark`, `white`, `black`, `simple`, `moon`, `solarized`, `dracula`.
- Readable: at most about six lines per slide; the detail goes in the notes.

## HTML decks (only when asked)

### The format

Write `<section>` elements, one per slide, nothing else around them: no `<html>`, `<head>`, `<body>` or `<script>`
(the engine is Cerea's: it removes `<script>`, `on...` handlers, remote files and frames from your HTML, so do not
rely on them). Put CSS in a `<style>` block before
the first section. Nested sections make vertical stacks. Put notes in `<aside class="notes">` inside the section.

```html
<style>
	.reveal .slides section {
		padding: 72px 96px;
	}
	h2 {
		font-size: 54px;
	}
</style>
<section data-background-gradient="linear-gradient(135deg,#0b1020,#3b1a6b)" style="color:#fff">
	<h2>Three things to remember</h2>
	<ul>
		<li>Revenue grew</li>
		<li>Support load fell</li>
	</ul>
	<aside class="notes">Say the numbers once.</aside>
</section>
```

- **Design freely at 1280 x 720.** The slide is that fixed size and scales to fit. Use your own CSS: grids, cards,
  gradients, inline SVG, CSS shapes for diagrams. Do the layout in a `div` inside the section, not on the section.
- **Backgrounds:** `data-background-color="#111"` or `data-background-gradient="linear-gradient(...)"` on the section.
- **Fragments:** `class="fragment"` on an element reveals it step by step.
- **Brand variables** are always defined: `var(--brand-accent)`, `var(--brand-font)` and, when the user's
  organisation set one, `var(--brand-logo-url)` (use as `background: var(--brand-logo-url) center / contain no-repeat`).
  Use them for the accent colour and font unless the user asks for another look; nothing forces you to.
- **Images:** remote images are blocked. Use inline SVG, CSS, or a small `data:` URL.
- **No theme is applied unless you name one.** Optional: `data-theme="dracula"` on the first section (or `theme:
dracula` in front matter) gives reveal.js styling. Names: `cerea`, `cerea-dark`, `white`, `black`, `simple`, `moon`,
  `solarized`, `dracula`. Skip it when you are designing the look yourself.
- **Math:** write LaTeX with `$x^2$` or `\(x^2\)` inline and `$$...$$` or `\[...\]` for display; Cerea renders it
  with KaTeX before the deck is shown (matrices, `aligned`, `cases`, `\newcommand` and chemistry with `\ce{H2O}` work).
  Use it where the topic calls for formulas. Prices are safe (`$5 and $10` stays text); write `\$` for a literal
  dollar next to a formula. Code blocks are left alone.
- **Readable:** body text at least 24px, headings 44px or more, strong contrast, at most about six lines per slide.

## Good decks

- One idea per slide; the heading says it ("Support load fell", not "Support").
- Detail goes in the notes; the slide is for the audience.
- About one slide per minute; ten slides unless asked otherwise. Open with a title slide, close with the decision.
- Never invent figures; use what the user gave you or label placeholders.

## Delivering and changing

Create the artifact with the artifact tool, then tell the user in one or two lines what is in it and that they can
present it full screen, download a PDF or (a Markdown deck) press PowerPoint for an editable file. Do not ask a question in the same step. Change it as any artifact: small
edits with an update, larger ones by rewriting with the same identifier.

A designed HTML example is in `references/example-deck.html`.
