/**
 * The viewer's stylesheet is nested under `.cerea-pdf`, so what pdf.js reads from the document
 * element has to be declared there on its own (`scopePdfViewerCss` in vite.config.ts). This fails
 * when a release reads another variable: add it to that list.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const sources = ["legacy/build/pdf.mjs", "legacy/web/pdf_viewer.mjs"].map((file) =>
	readFileSync(require.resolve(`pdfjs-dist/${file}`), "utf8")
);

describe("the variables pdf.js reads from the document element", () => {
	it("are exactly the two the build declares on :root", () => {
		// Every read of a custom property, wherever from: a read through an alias of the
		// document element cannot slip past.
		const names = sources.flatMap((source) =>
			[...source.matchAll(/getPropertyValue\(\s*["'`](--[\w-]+)/g)].map((found) => found[1])
		);
		expect([...new Set(names)].sort()).toEqual(["--freetext-padding", "--outline-width"]);
		// And no other place takes the document element's style, to read by a computed name.
		const reads = sources.flatMap((source) => [
			...source.matchAll(/getComputedStyle\(\s*document\.documentElement\b/g),
		]);
		expect(reads).toHaveLength(2);
	});
});
