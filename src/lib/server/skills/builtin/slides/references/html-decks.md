# HTML decks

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

A designed example is in `references/example-deck.html`.
