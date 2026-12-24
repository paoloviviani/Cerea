import { describe, expect, it } from "vitest";
import { PictureScanError, findPictures } from "./markdownPictures";

const found = (markdown: string) => findPictures(markdown, { spacedNames: true });
const written = (markdown: string) =>
	found(markdown).map((p) => markdown.slice(p.addressStart, p.addressEnd));

describe("where the pictures are", () => {
	it("gives the address as written, decoded, and the alt text", () => {
		const md = '\uFEFF> 1. ![a [b]](<my chart.png> "t")\r\n\t![c](d\\(1\\).png)';
		expect(
			found(md).map((p) => [md.slice(p.addressStart, p.addressEnd), p.address, p.alt])
		).toEqual([
			["<my chart.png>", "my chart.png", "a [b]"],
			["d\\(1\\).png", "d(1).png", "c"],
		]);
	});

	it("reads an unbracketed name with spaces in plain text only", () => {
		expect(written('![*a*](my chart (1).png "A title")')).toEqual(["my chart (1).png"]);
		for (const no of [
			"`![a](my chart.png)`",
			"    ![a](my chart.png)",
			"<!-- ![a](my chart.png) -->",
			"\\![a](my chart.png)",
			"![a](my\nchart.png)",
			"Great![1](see page 4)",
		]) {
			expect(written(no)).toEqual([]);
		}
	});

	it("maps offsets past long data: addresses, and is fast on many MB", () => {
		const data = `data:image/png;base64,${"A".repeat(14_000_000)}`;
		const md = `![a](${data})\n![b](${data})\n![c](c.png)`;
		const at = performance.now();
		const pictures = found(md);
		expect(performance.now() - at).toBeLessThan(3000);
		expect(pictures.map((p) => p.address)).toEqual([data, data, "c.png"]);
		expect(written(md)).toEqual([data, data, "c.png"]);
	});

	it.each([
		["spaces after an address", `![a](x${" ".repeat(10_000)}y`],
		["unclosed pictures to 200 KB", "![a](b ".repeat(Math.ceil(204_800 / 7))],
		["openings to 64 KB", "![".repeat(32_768)],
		[
			"a 300 KB table with code spans",
			"![p](a.png)\n\n| a | b |\n|-|-|\n" + "| `code` | `x` y, plain text here |\n".repeat(8000),
		],
		["200 KB of stars", `![p](a.png) ${"a*b **c ".repeat(25_600)}`],
		["100 000 quote marks", `${"> ".repeat(100_000)}![p](a.png)`],
		["pictures nested 2000 deep", `${"![".repeat(2000)}a${"](x.png)".repeat(2000)}`],
	])("is quick on %s", (_what, markdown) => {
		const at = performance.now();
		try {
			found(markdown);
		} catch (err) {
			// Refused rather than parsed: past the bounds.
			expect(err).toBeInstanceOf(PictureScanError);
		}
		expect(performance.now() - at).toBeLessThan(3000);
	});
});
