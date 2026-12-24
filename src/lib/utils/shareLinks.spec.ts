import { afterEach, describe, expect, it, vi } from "vitest";
import { fileShareIds, listShares } from "./shareLinks.ts";

const calls: string[] = [];

function answering(pages: unknown[]) {
	calls.length = 0;
	vi.stubGlobal("fetch", async (url: string) => {
		calls.push(url);
		return Response.json(pages[calls.length - 1]);
	});
}

afterEach(() => vi.unstubAllGlobals());

describe("listShares", () => {
	it("reads every page", async () => {
		answering([
			{ enabled: true, items: [{ id: "a" }], nextCursor: "next" },
			{ enabled: true, items: [{ id: "b" }], nextCursor: null },
		]);
		const listed = await listShares();
		expect(listed.data.map((link) => link.id)).toEqual(["a", "b"]);
		expect(calls).toEqual(["/api/v3/shares?limit=500", "/api/v3/shares?limit=500&cursor=next"]);
	});

	it("throws the server's own sentence", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({ code: "forbidden", detail: "Sharing is turned off." }, { status: 403 })
		);
		await expect(listShares()).rejects.toThrow("Sharing is turned off.");
	});
});

describe("fileShareIds", () => {
	const sha = "1".repeat(64);
	const version = (id: string, contentKey = sha) => ({ id, name: "r.pdf", contentKey });

	it("finds the produced version with the name and digest, not the attached file", async () => {
		answering([
			{ items: [{ id: "f1", versions: [version("fatt_1")] }], nextCursor: "n" },
			{
				items: [{ id: "f2", versions: [version("fver_0", "other"), version("fver_1")] }],
				nextCursor: null,
			},
		]);
		expect(await fileShareIds("c1", "r.pdf", sha)).toEqual({ fileId: "f2", versionId: "fver_1" });
		expect(calls[0]).toBe("/api/v3/conversations/c1/files?limit=100");
	});

	it("is null when nothing made matches", async () => {
		answering([{ items: [], nextCursor: null }]);
		expect(await fileShareIds("c1", "r.pdf", sha)).toBeNull();
	});
});
