import { describe, expect, it, vi } from "vitest";

const downloadFile = vi.fn();
vi.mock("$lib/server/files/downloadFile", () => ({ downloadFile }));

const { conversationPictures, CEREA_FILE } = await import("./conversationPictures");
const HASH = "a".repeat(64);

describe("conversationPictures", () => {
	it("reads cerea-file references from the conversation's store", async () => {
		downloadFile.mockResolvedValueOnce({ bytes: Buffer.from("x"), mime: "image/png" });
		const out = await conversationPictures("c1")(`cerea-file:${HASH}`);
		expect(downloadFile).toHaveBeenCalledWith(HASH, "c1", { raw: true });
		expect(out?.mime).toBe("image/png");
	});

	it("does not resolve anything else, and swallows refusals", async () => {
		downloadFile.mockClear();
		const resolve = conversationPictures("c1");
		for (const ref of [
			"cerea-file:abc",
			`cerea-file:${HASH}.png`,
			"files/x.png",
			`CEREA-FILE:${HASH}`,
		]) {
			expect(await resolve(ref)).toBeUndefined();
		}
		expect(downloadFile).not.toHaveBeenCalled();
		downloadFile.mockRejectedValueOnce(new Error("403"));
		expect(await resolve(`cerea-file:${HASH}`)).toBeUndefined();
		expect(CEREA_FILE.test(`cerea-file:${HASH}`)).toBe(true);
	});
});
