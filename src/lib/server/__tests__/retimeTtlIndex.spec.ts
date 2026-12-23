import { describe, expect, it } from "vitest";
import { ready, collections, retimeTtlIndex } from "#lib/server/database.ts";

await ready;

describe("retimeTtlIndex", () => {
	it("gives an index made with another delay the new one", async () => {
		const oauth = collections.localConnectorOauth;
		const delay = async () =>
			(await oauth.indexes()).find((index) => index.key.expiresAt)?.expireAfterSeconds;
		await retimeTtlIndex(oauth, { expiresAt: 1 }, 0);
		expect(await delay()).toBe(0);
		await retimeTtlIndex(oauth, { expiresAt: 1 }, 60);
		expect(await delay()).toBe(60);
	});
});
