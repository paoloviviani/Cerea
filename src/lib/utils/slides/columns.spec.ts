import { describe, expect, it } from "vitest";
import { expandColumns, splitColumns } from "./columns";

describe("splitColumns", () => {
	it("keeps the # or ## title above the columns", () => {
		expect(
			splitColumns("## Before and after\n\n- a\n- b\n|||\n![x](data:image/png;base64,AA==)")
		).toEqual({
			head: "## Before and after",
			left: "\n- a\n- b",
			right: "![x](data:image/png;base64,AA==)",
		});
	});

	it("reads a ### heading at the top of a column as that column's heading", () => {
		const s = splitColumns("## Compare\n### Old\n- slow\n|||\n### New\n- fast");
		expect(s?.head).toBe("## Compare");
		expect(s?.left).toBe("### Old\n- slow");
		expect(s?.right).toBe("### New\n- fast");
		// no title at all: the first heading is a column heading
		expect(splitColumns("### Old\n- slow\n|||\n### New")?.head).toBe("");
	});

	it("ignores ||| inside a code fence, and without a separator is null", () => {
		expect(splitColumns("## T\n\n```\n|||\n```\n")).toBeNull();
		expect(splitColumns("## T\n\n- a")).toBeNull();
	});

	it("takes only the first separator", () => {
		expect(splitColumns("## T\na\n|||\nb\n|||\nc")?.right).toBe("b\n|||\nc");
	});
});

describe("expandColumns", () => {
	it("leaves a deck without columns exactly as it was", () => {
		const md = "# A\n\n---\n\n## B\n\n- x\n";
		expect(expandColumns(md)).toBe(md);
	});

	it("writes a two-column slide as divs, keeping the title, the notes and the other slides", () => {
		const out = expandColumns("# A\n\n---\n\n## B\n- x\n|||\n- y\n\nNote: say it\n\n---\n\n## C\n");
		expect(out).toContain(
			'## B\n<div class="cerea-cols"><div class="cerea-col">\n\n- x\n\n</div><div class="cerea-col">\n\n- y\n\n</div></div>'
		);
		expect(out).toContain("\nNote: say it\n");
		expect(out.split("\n---\n")).toHaveLength(3);
		expect(out.indexOf("Note: say it")).toBeGreaterThan(out.indexOf("</div></div>"));
	});

	it("does not split a code fence that holds a --- or |||", () => {
		const md = "## T\n\n```\n---\n|||\n```\n";
		expect(expandColumns(md)).toBe(md);
	});
});
