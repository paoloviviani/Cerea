import { describe, expect, it } from "vitest";
import { hasNonFinitePosition } from "./positions";
import { annotatedPdf, plainPdf, signedPdf } from "./testPdfs";

const has = (text: string) => hasNonFinitePosition(Buffer.from(text, "latin1"));

describe("a position that is not a number", () => {
	it.each([
		"<< /Subtype /FreeText /Rect [NaN NaN NaN NaN] >>",
		"/Rect[0 0 Infinity 10]",
		"/QuadPoints [1 2 3 4 5 6 7 -Infinity]",
		"/InkList [[1 2 3 4] [5 6\nNaN 8]]",
		"/BBox [0 0 NaN 1]",
		"/Matrix [1 0 0 1 NaN 0]",
		"/L [0 0 NaN 1]",
		"/Vertices [0 0 1 NaN]",
	])("is found: %s", (text) => {
		expect(has(text)).toBe(true);
	});

	it.each([
		"/Rect [0 0 612 792] /Contents (NaN)",
		"/InkList [[1 2] [3 4]] >> (Infinity)",
		"/Contents (The result was NaN, or Infinity.) /Rect [1.50 -2 3 4]",
		"/Length [NaN] /Dest [NaN]",
		"/Rect [1 2 3 4] NaN",
	])("is not found: %s", (text) => {
		expect(has(text)).toBe(false);
	});

	it("accepts ordinary files, one with the word in its text and one pdf.js wrote on", async () => {
		for (const bytes of [
			plainPdf(),
			plainPdf("NaN and Infinity are not numbers"),
			signedPdf(),
			await annotatedPdf(plainPdf(), "NaN"),
		]) {
			expect(hasNonFinitePosition(bytes)).toBe(false);
		}
	});

	it("takes no longer than the input is long on hostile bytes", () => {
		const started = performance.now();
		expect(has("/Rect [".repeat(500_000))).toBe(false);
		expect(has(`/InkList ${"[".repeat(5_000_000)}`)).toBe(false);
		expect(has(`/InkList [${"[1 2] ".repeat(1_000_000)}NaN]`)).toBe(true);
		expect(has(`/Rect ${" ".repeat(5_000_000)}`)).toBe(false);
		expect(performance.now() - started).toBeLessThan(10_000);
	});
});
