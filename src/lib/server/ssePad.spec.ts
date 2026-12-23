import { describe, expect, it } from "vitest";
import { BUCKET, padded } from "./ssePad.ts";

const size = (text: string) => Buffer.byteLength(JSON.stringify(padded({ type: "stream", text })));

describe("stream padding", () => {
	it("brings the data to a multiple of the bucket, in bytes", () => {
		for (const text of [
			"",
			"a",
			"é€𝄞",
			'quo"te\n',
			"x".repeat(BUCKET),
			"y".repeat(5 * BUCKET + 7),
		]) {
			expect(size(text) % BUCKET).toBe(0);
		}
	});

	it("gives short texts of different length the same size", () => {
		expect(size("yes")).toBe(size("a somewhat longer answer"));
	});

	it("keeps the data as it was", () => {
		const { pad, ...rest } = padded({ type: "stream", text: "hi" });
		expect(pad).toMatch(/^x*$/);
		expect(rest).toEqual({ type: "stream", text: "hi" });
	});
});
