import { describe, expect, it } from "vitest";
import {
	fileRef,
	fileUrl,
	hideFileUrl,
	parseFileRef,
	showFileRefs,
	withoutFileRefs,
} from "./documentFiles";

const sha = "0123456789abcdef".repeat(4);

describe("document file references", () => {
	it("a reference names a stored file by its hash", () => {
		expect(fileRef(sha)).toBe(`cerea-file:${sha}`);
		expect(parseFileRef(fileRef(sha))).toBe(sha);
		expect(parseFileRef(` cerea-file:${sha} `)).toBe(sha);
	});

	it("anything else is not a reference", () => {
		for (const other of [
			"https://example.com/a.png",
			"data:image/png;base64,AAAA",
			"cerea-file:abc",
			`cerea-file:${sha.toUpperCase()}`,
			`cerea-file:${sha}/x`,
		]) {
			expect(parseFileRef(other)).toBeUndefined();
		}
	});

	it("shows references through the chat's file address and leaves other pictures alone", () => {
		const md = `![a](cerea-file:${sha}) and ![b](https://example.com/b.png)\n`;
		expect(showFileRefs(md, "/chat", "c1")).toBe(
			`![a](/chat/conversation/c1/output/${sha}) and ![b](https://example.com/b.png)\n`
		);
		expect(fileUrl("", "c1", sha)).toBe(`/conversation/c1/output/${sha}`);
	});

	it("turns the page address back into the reference", () => {
		expect(hideFileUrl(fileUrl("/chat", "c1", sha), "/chat", "c1")).toBe(fileRef(sha));
		expect(hideFileUrl(`${fileUrl("/chat", "c1", sha)}?thumb=64`, "/chat", "c1")).toBe(
			fileRef(sha)
		);
		expect(hideFileUrl("https://example.com/x.png", "/chat", "c1")).toBe(
			"https://example.com/x.png"
		);
	});

	it("a public reader gets the alt text where a picture was", () => {
		expect(withoutFileRefs(`Look: ![the chart](cerea-file:${sha}) done`)).toBe(
			"Look: the chart done"
		);
	});
});
