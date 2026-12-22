/** ADR 0161 step 1, live-inference rows and the retired collections: rows under either key. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId, type Collection, type Document } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const cache = await import("#lib/server/webFetchCache.ts");
const turns = await import("#lib/server/generation/turnState.ts");
const withheld = await import("#lib/server/files/withheldDownloadToken.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

const NAMES = [
	"generations",
	"turnStates",
	"liveDocuments",
	"webFetchCache",
	"parkedCalls",
	"messageEvents",
	"mcpOauthPending",
	"localConnectorOauth",
	"withheldDownloadTokens",
	"assistants",
	"reports",
	"sharedConversations",
] as const;

const OWNER_FIELD: Partial<Record<(typeof NAMES)[number], string>> = {
	withheldDownloadTokens: "owner",
	assistants: "createdById",
	reports: "createdBy",
};

const rows = async (name: string): Promise<Collection<Document>> =>
	(await dbm.Database.getInstance()).rawCollection(name);

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
});
afterEach(async () => {
	await h.disableRekey();
	for (const c of NAMES) await (await rows(c)).deleteMany({});
});

describe("the web fetch cache", () => {
	const entry = (text: string) => ({
		finalUrl: "https://example.org/",
		title: "t",
		text,
		contentHash: "h",
		contentType: "text/html",
		extractedBy: "x" as never,
	});

	it("serves and replaces one row across the keys, never to another user", async () => {
		h.switchOffRekey();
		const conversationId = new ObjectId();
		const mine = { conversationId, userId: a._id };
		await cache.putCachedFetch(mine, "https://example.org/", entry("old"));
		const webFetch = await rows("webFetchCache");
		expect((await webFetch.findOne({}))?.userId).toEqual(a._id);
		await h.enableRekey();
		expect((await cache.getCachedFetch(mine, "https://example.org/"))?.text).toBe("old");
		expect(
			await cache.getCachedFetch({ conversationId, userId: b._id }, "https://example.org/")
		).toBeNull();
		await cache.putCachedFetch(mine, "https://example.org/", entry("new"));
		expect(await webFetch.find({}).toArray()).toMatchObject([{ userId: "gw-a", text: "new" }]);
	});
});

describe("turn state", () => {
	it("is written under the account id while off and the person key while on", async () => {
		h.switchOffRekey();
		const key = { conversationId: new ObjectId(), messageId: "m", producerId: "p", userId: a._id };
		await turns.turnAwaitingInput(key);
		const states = await rows("turnStates");
		expect((await states.findOne({}))?.userId).toEqual(a._id);
		await h.enableRekey();
		await turns.turnAwaitingInput(key);
		expect(await states.find({}).toArray()).toMatchObject([{ userId: "gw-a" }]);
	});
});

describe("withheld download tokens", () => {
	it("are spent by their owner under either key, never by another user", async () => {
		const conversationId = new ObjectId();
		const mint = () =>
			withheld.mintWithheldDownloadToken({
				owner: a._id.toString(),
				conversationId,
				sha256: "s",
			});
		const spend = (token: string, user: Person) =>
			withheld.consumeWithheldDownloadToken(token, {
				owner: user._id.toString(),
				conversationId,
			});
		const old = await mint();
		await h.enableRekey();
		const keyed = await mint();
		expect((await (await rows("withheldDownloadTokens")).find({}).toArray())[1].owner).toBe("gw-a");
		expect(await spend(old, a)).toEqual({ sha256: "s" });
		await expect(spend(keyed, b)).rejects.toMatchObject({ status: 403 });
		expect(await spend(await mint(), a)).toEqual({ sha256: "s" });
	});
});

describe("erasure and merge", () => {
	it.each(NAMES)("covers both keys of %s", async (name) => {
		await h.enableRekey();
		const field = OWNER_FIELD[name] ?? "userId";
		const collection = await rows(name);
		const asString = name === "withheldDownloadTokens";
		for (const owner of [a._id, a.gatewayUserId, b.gatewayUserId]) {
			await collection.insertOne({
				[field]: asString ? owner.toString() : owner,
				conversationId: new ObjectId(),
				messageId: new ObjectId().toString(),
				generationId: new ObjectId().toString(),
				parkedCallId: new ObjectId().toString(),
				tokenHash: new ObjectId().toString(),
				state: new ObjectId().toString(),
				url: "u",
				name: "n",
			});
		}
		const entry = h.entryFor(name);
		const count = async () =>
			collection.countDocuments({ [field]: { $in: [a._id, a._id.toString(), "gw-a"] } });
		expect(await count()).toBe(2);
		await entry.erase(a._id, h.NO_CONVERSATIONS);
		expect(await count()).toBe(0);
		expect(await collection.countDocuments()).toBe(1);
		await entry.merge(b._id, a._id);
		const merged = await collection.countDocuments({ [field]: "gw-b" });
		expect(merged).toBe(0);
	});
});
