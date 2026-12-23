import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { Database, ready, retimeTtlIndex } from "#lib/server/database.ts";

await ready;

describe("retimeTtlIndex", () => {
	it("gives an index made with another delay the new one", async () => {
		// A collection of its own: startup sets the real one's index without being awaited.
		const rows = (await Database.getInstance()).rawCollection(`retimeTtlIndex.${new ObjectId()}`);
		const delay = async () =>
			(await rows.indexes()).find((index) => index.key.expiresAt)?.expireAfterSeconds;
		try {
			await retimeTtlIndex(rows, { expiresAt: 1 }, 0);
			expect(await delay()).toBe(0);
			await retimeTtlIndex(rows, { expiresAt: 1 }, 60);
			expect(await delay()).toBe(60);
		} finally {
			await rows.drop();
		}
	});
});
