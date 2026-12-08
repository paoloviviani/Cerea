import { describe, expect, it, vi } from "vitest";

// vitest serves stylesheets imported with ?raw as empty text; only the structure is checked here
vi.mock("$lib/server/slideDefaults", () => ({ slideDefaults: () => ({}) }));

import { buildStaticPrintDocument } from "./staticPrint";

const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("buildStaticPrintDocument", () => {
	it("lays a Markdown deck out as one page per slide, with no script and the print-pdf switch", async () => {
		const { html, slides, title } = await buildStaticPrintDocument({
			content:
				"---\ntitle: Review\n---\n# Review\n\nsub\n\n---\n\n## Two\n\n- a\n- b\n\nNote: hi\n",
		});
		expect(slides).toBe(2);
		expect(title).toBe("Review");
		expect(html).toContain('<html lang="en" class="print-pdf">');
		expect(html.match(/class="cerea-page"/g)).toHaveLength(2);
		expect(html).toContain("<li>a</li>");
		expect(html).not.toMatch(/<script/i);
		expect(html).toContain("script-src 'none'");
		// notes stay out of the pages unless asked for
		expect(html).not.toContain("hi</div>");
	});

	it("lays a two-column slide out as two divs, the title above and the notes off the page", async () => {
		const { html } = await buildStaticPrintDocument({
			content: `## Two\n\n- left\n|||\n![p](${PNG})\n\nNote: n\n`,
		});
		expect(html).toMatch(
			/<h2[^>]*>Two<\/h2>\s*<div class="cerea-cols"><div class="cerea-col">\s*<ul>\s*<li>left<\/li>/
		);
		expect(html).toMatch(/<div class="cerea-col">\s*<p><img src="data:image\/png/);
		expect(html).not.toContain("|||");
	});

	it("keeps a slide separator inside a code fence in its slide", async () => {
		const { slides, html } = await buildStaticPrintDocument({
			content: "## A\n\n```\nx\n---\ny\n```\n\n---\n\n## B",
		});
		expect(slides).toBe(2);
		expect(html).toContain("<pre>");
	});

	it("puts notes on pages of their own when asked", async () => {
		const { html } = await buildStaticPrintDocument({
			content: "## A\n\nNote: say <b>this</b>\n",
			notes: true,
		});
		expect(html).toContain('class="cerea-notes-page"');
		expect(html).toContain("say &lt;b&gt;this&lt;/b&gt;");
	});

	it("flattens an HTML deck's stacks, keeps its styles and carries validated backgrounds", async () => {
		const { html, slides } = await buildStaticPrintDocument({
			content: `<style>.talk{color:red}</style>
<section data-background-gradient="linear-gradient(135deg,#0b1020,#3b1a6b)"><div class="talk">one</div><aside class="notes">n</aside></section>
<section><section data-background-color="#112233">two</section><section data-background-image="${PNG}">three</section></section>
<section data-background-color="red;position:fixed">four</section>`,
		});
		expect(slides).toBe(4);
		expect(html).toContain(".talk{color:red}");
		expect(html).toContain("background:linear-gradient(135deg,#0b1020,#3b1a6b)");
		expect(html).toContain("background-color:#112233");
		expect(html).toContain(`url(&quot;${PNG}&quot;)`);
		// an unvalidated value never reaches the style attribute
		expect(html).not.toContain("position:fixed");
		// the notes element is not left in the slide
		expect(html).not.toContain('class="notes"');
	});
});
