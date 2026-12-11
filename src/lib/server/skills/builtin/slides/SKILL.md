---
name: slides
description: >
  Write slides to show or share in the chat: a Markdown deck (slides separated by ---) shown in the side panel
  with presenting, notes, a PDF download and an editable PowerPoint export. The default for any deck, slides or
  presentation request. Not for .pptx files asked for by name or uploaded (the powerpoint skill); an HTML deck only
  for an explicit request for something interactive or animated.
---

# Slides in the chat

You write the deck in an artifact of `type="slides"`. Cerea runs it with reveal.js in the side panel: the user can
step through it, present it full screen, read the notes, download a PDF, and press **PowerPoint** to get an editable
`.pptx`. **A Markdown deck is the default.**

Document routing is in your instructions; never ask which. A request for PowerPoint, a pptx, a deck to edit in
PowerPoint, their own template or an uploaded deck (including a "fancy" or "designed" one) is the `powerpoint`
skill. If you cannot create artifacts in this conversation, say so and offer the PowerPoint route. After delivering,
say once in a few words that the user can press **PowerPoint** for an editable file.

**HTML decks** are only for an explicit request for something interactive, animated, "like a web page" or a design
the Markdown deck cannot give. Read `references/html-decks.md` (load_skill_file) first; the user changes an HTML deck
by asking you.

## The Markdown deck

Slides separated by a line of `---`; `Note:` starts a slide's speaker notes; `|||` splits a slide in two columns;
optional front matter (`title`, `theme`, `accent`, `font`, `logo`) first. See `references/example-markdown.md`.

- **One idea per slide.** A `#` heading for the title slide, `##` for the others, then a few bullets, a short
  paragraph, an image, one table or two columns. Keep to what also fits a PowerPoint slide: headings, bullets (one
  level of nesting), images, a table, two columns, notes: that is what the export carries over.
- **Two columns:** a line of exactly `|||` between them, with a blank line before and after. The `##` title stays
  above; the text before `|||` is the left column, the text after it (up to `Note:`) the right one; a `###` heading
  at the top of a column is that column's heading. Only two columns.

  ```markdown
  ## Before and after

  - Slow to start
  - Hard to share

  |||

  ![The new screen](data:image/png;base64,...)
  ```

- **Never write raw HTML in a Markdown deck** (`<div>`, `style=`, `<ul>`, `<img>`): the PowerPoint file cannot keep
  it. For columns use `|||`; a free-form designed slide is an HTML deck or a `.pptx` from the `powerpoint` skill.
- **Images:** remote images are blocked; use a file from the conversation or a small `data:` URL.
- **Code** fences with a language are highlighted; **math** is written `$x^2$` and `$$...$$`.
- **Theme:** none unless asked; `theme: cerea` in the front matter, `accent:` for a colour. Names: `cerea`,
  `cerea-dark`, `white`, `black`, `simple`, `moon`, `solarized`, `dracula`.

## Good decks

- One idea per slide; the heading says it ("Support load fell", not "Support"). About six lines at most; the detail
  goes in the notes.
- About one slide per minute; ten slides unless asked otherwise. Open with a title slide, close with the decision.
- Never invent figures; use what the user gave you or label placeholders. Sample slides never carry the user's
  organisation or any real person's name unless they asked.

## Delivering and changing

Create the artifact, then tell the user in one or two lines what is in it and that they can present it full screen,
download a PDF or press PowerPoint. Change it as any artifact: small edits with an update, larger ones by rewriting
with the same identifier.
