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

	it("counts raw HTML and rules as left out", () => {
		const out = ok("## A\n\n<div>hi</div>\n\n- x");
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
