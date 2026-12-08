import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "$lib/server/database";
import { baseSharesViewerOnly } from "./baseSharesViewerOnly";

beforeAll(async () => {
	await ready;
});
afterEach(async () => {
	await collections.vectorStores.deleteMany({});
});

async function base(shares: unknown[]) {
	const _id = new ObjectId();
	await collections.vectorStores.insertOne({
		_id,
		name: "kb",
		ownerId: new ObjectId(),
		embeddingModel: "embed",
		dimensions: null,
		chunkChars: 1200,
		chunkOverlap: 150,
		shares,
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

describe("editor shares on bases become viewer shares", () => {
	it("rewrites editor shares only, keeps the rest, and is idempotent", async () => {
		const mixed = await base([
			{ kind: "user", principal: "a@example.org", role: "editor" },
			{ kind: "group", principal: "team", role: "viewer" },
			{ kind: "user", principal: "b@example.org", role: "editor" },
		]);
		const clean = await base([{ kind: "user", principal: "c@example.org", role: "viewer" }]);
		const none = await base([]);

		expect(await baseSharesViewerOnly(collections)).toBe(1);
		const row = await collections.vectorStores.findOne({ _id: mixed });
		expect(row?.shares.map((s) => [s.principal, s.role])).toEqual([
			["a@example.org", "viewer"],
			["team", "viewer"],
			["b@example.org", "viewer"],
		]);
		expect((await collections.vectorStores.findOne({ _id: clean }))?.shares).toHaveLength(1);
		expect((await collections.vectorStores.findOne({ _id: none }))?.shares).toEqual([]);

		expect(await baseSharesViewerOnly(collections)).toBe(0);
	});
});
