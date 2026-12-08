import { describe, expect, it } from "vitest";
import { deckToPptx, splitSlides, type DeckPptx } from "./pptxSpec";

const PNG =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function ok(content: string): DeckPptx {
	const out = deckToPptx(content);
	if ("error" in out) throw new Error(out.error);
	return out;
}

describe("splitSlides", () => {
	it("splits on --- lines but not inside a code fence", () => {
		const parts = splitSlides("# A\n\n---\n\n```\nx\n---\ny\n```\n\n---\n\n## C");
		expect(parts).toHaveLength(3);
		expect(parts[1]).toContain("---\ny");
	});
});

describe("deckToPptx", () => {
	it("makes a title slide, a content slide with bullets and notes, and a section slide", () => {
		const { spec } = ok(
			[
				"---",
				"title: Quarterly review",
				"accent: #7008e7",
				"---",
				"# Quarterly review",
				"",
				"Where we are",
				"",
				"Note: Welcome.",
				"",
				"---",
				"",
				"## Three things",
				"",
				"- **Revenue** grew",
				"  - in every region",
				"- Support fell",
				"",
				"Note: Say the numbers once.",
				"",
				"---",
				"",
				"## Next steps",
			].join("\n")
		);
		expect(spec.title).toBe("Quarterly review");
		expect(spec.theme).toEqual({ accent: "7008e7" });
		expect(spec.slides.map((s) => s.layout)).toEqual(["title", "title_content", "section"]);
		expect(spec.slides[0]).toMatchObject({
			title: "Quarterly review",
			subtitle: "Where we are",
			notes: "Welcome.",
		});
		expect(spec.slides[1].title).toBe("Three things");
		expect(spec.slides[1].notes).toBe("Say the numbers once.");
		expect(spec.slides[1].body).toEqual([
			{
				type: "list",
				ordered: false,
				items: [
					{
						runs: [{ text: "Revenue", bold: true }, { text: " grew" }],
						children: ["in every region"],
					},
					"Support fell",
				],
			},
		]);
	});

	it("carries a table, a code block, a link and a quote", () => {
		const { spec } = ok(
			[
				"## Data",
				"",
				"| Region | Sales |",
				"| :-- | --: |",
				"| North | 10 |",
				"",
				"```python",
				"print(1)",
				"```",
				"",
				"See [the plan](https://example.com/plan).",
				"",
				"> Measure twice",
			].join("\n")
		);
		const body = spec.slides[0].body as Array<Record<string, unknown>>;
		expect(body[0]).toMatchObject({
			type: "table",
			header: ["Region", "Sales"],
			rows: [["North", "10"]],
			align: ["left", "right"],
		});
		expect(body[1]).toMatchObject({ type: "code", text: "print(1)", language: "python" });
		expect(body[2]).toMatchObject({
			type: "paragraph",
			runs: [
				{ text: "See " },
				{ text: "the plan", link: "https://example.com/plan" },
				{ text: "." },
			],
		});
		expect(body[3]).toMatchObject({ type: "quote", text: "Measure twice" });
	});

	it("passes data: images as files and counts the ones it cannot place", () => {
		const out = ok(
			`## Pictures\n\n![logo](${PNG})\n\n![remote](https://example.com/a.png)\n\n![vector](data:image/svg+xml;base64,PHN2Zy8+)`
		);
		expect(out.images).toHaveLength(1);
		expect(out.images[0].name).toBe("deck-image-1.png");
		expect(out.images[0].bytes.length).toBeGreaterThan(20);
		expect(out.spec.slides[0].body).toEqual([
			{ type: "image", image: "deck-image-1.png", alt: "logo" },
		]);
		expect(out.dropped.images).toBe(2);
	});

	it("counts HTML it cannot carry and rules as left out", () => {
		const out = ok('## A\n\n<video src="a.mp4"></video>\n\n- x');
		expect(out.dropped.html).toBe(1);
		expect(out.spec.slides[0].body).toHaveLength(1);
	});

	it("honours a .slide class comment for the layout", () => {
		const { spec } = ok('# Hello\n\n<!-- .slide: class="section" -->\n\nbody text');
		expect(spec.slides[0].layout).toBe("title_content");
		const second = ok('## One\n\n---\n\n<!-- .slide: class="title" -->\n\n# Two\n\nsub').spec;
		expect(second.slides[1]).toMatchObject({ layout: "title", subtitle: "sub" });
	});

	it("refuses an HTML deck", () => {
		expect(deckToPptx("<section><h2>A</h2></section>")).toEqual({ error: "html" });
	});

	it("keeps math as the text it was written as", () => {
		const { spec } = ok("## Formula\n\nThe area is $x^2$.");
		expect(spec.slides[0].body).toEqual([{ type: "paragraph", text: "The area is $x^2$." }]);
	});
});

describe("two columns", () => {
	it("makes the Two Content layout of a `|||` slide, the title staying above", () => {
		const out = ok(`## Pros and cons\n\n- fast\n- cheap\n|||\n![chart](${PNG})\n\nNote: n`);
		expect(out.spec.slides[0]).toMatchObject({
			layout: "two_content",
			title: "Pros and cons",
			notes: "n",
			body: [{ type: "list", items: ["fast", "cheap"] }],
			body_right: [{ type: "image", image: "deck-image-1.png", alt: "chart" }],
		});
		expect(out.images).toHaveLength(1);
		expect(out.custom).toEqual([]);
	});

	it("keeps column headings as bold text in their column", () => {
		const s = ok("## Compare\n### Old\n- slow\n|||\n### New\n- fast").spec.slides[0];
		expect(s.layout).toBe("two_content");
		expect(s.body?.[0]).toMatchObject({ type: "paragraph", runs: [{ text: "Old", bold: true }] });
		expect(s.body_right?.[0]).toMatchObject({
			type: "paragraph",
			runs: [{ text: "New", bold: true }],
		});
	});
});

describe("simple HTML in a Markdown deck", () => {
	// The owner's slide (2026-12-08): a flex div with a list and a data: image
	const OWNER = [
		"## Two columns",
		"",
		'<div style="display:flex; gap:40px; align-items:center">',
		'<ul style="flex:1"><li>First point</li><li><b>Second</b> point<ul><li>nested</li></ul></li></ul>',
		`<img src="${PNG}" alt="A pixel" style="width:300px">`,
		"</div>",
	].join("\n");

	it("keeps the list and the picture of the owner's slide as two columns, never title only", () => {
		const out = ok(`# Deck\n\n---\n\n${OWNER}`);
		const s = out.spec.slides[1];
		expect(s.layout).toBe("two_content");
		expect(s.title).toBe("Two columns");
		expect(s.body).toEqual([
			{
				type: "list",
				ordered: false,
				items: [
					"First point",
					{ runs: [{ text: "Second", bold: true }, { text: " point" }], children: ["nested"] },
				],
			},
		]);
		expect(s.body_right).toEqual([{ type: "image", image: "deck-image-1.png", alt: "A pixel" }]);
		expect(out.images).toHaveLength(1);
		expect(out.dropped).toEqual({ html: 0, images: 0, rules: 0 });
		expect(out.custom).toEqual([2]);
	});

	it("reads the same slide when blank lines split the div and Markdown sits inside it", () => {
		const s = ok(
			`## T\n\n<div style="display:grid;grid-template-columns:1fr 1fr">\n<div>\n\n- one\n- two\n\n</div>\n<div><img src="${PNG}"></div>\n</div>`
		).spec.slides[0];
		expect(s.layout).toBe("two_content");
		expect(s.body?.[0]).toMatchObject({ type: "list", items: ["one", "two"] });
		expect(s.body_right?.[0]).toMatchObject({ type: "image" });
	});

	it("keeps paragraphs, a table and a title written in HTML, without styles", () => {
		const s = ok(
			'<h2>Numbers</h2>\n<p style="color:red">Plain <em>and</em> <a href="https://x.org">linked</a></p>\n<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>'
		).spec.slides[0];
		expect(s.title).toBe("Numbers");
		expect(s.body).toEqual([
			{
				type: "paragraph",
				runs: [
					{ text: "Plain " },
					{ text: "and", italic: true },
					{ text: " " },
					{ text: "linked", link: "https://x.org" },
				],
			},
			{ type: "table", header: ["A", "B"], rows: [["1", "2"]] },
		]);
	});

	it("counts what it cannot carry: a remote picture, an svg, a third column", () => {
		const out = ok(
			`## T\n\n<div style="display:flex"><p>a</p><p>b</p><p>c</p></div>\n\n<svg><circle r="1"/></svg>\n\n<img src="https://x.org/a.png">`
		);
		expect(out.dropped.html).toBe(2);
		expect(out.dropped.images).toBe(1);
		expect(out.spec.slides[0].layout).toBe("title_content");
		expect(out.spec.slides[0].body).toHaveLength(3); // a, b, c one under the other
		expect(out.custom).toEqual([1]);
	});

	it("takes a data: picture written as an HTML tag inside a paragraph", () => {
		const out = ok(`## T\n\ntext <img src="${PNG}" alt="p"> more`);
		expect(out.images).toHaveLength(1);
		expect(out.custom).toEqual([1]);
	});

	it("lists no custom slide for a plain Markdown deck", () => {
		expect(ok("# A\n\n---\n\n## B\n\n- x").custom).toEqual([]);
	});
});
