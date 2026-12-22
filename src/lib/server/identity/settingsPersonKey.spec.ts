/** ADR 0161 step 1, `settings`: one row per account, under either key, off and on. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const { indexesReady } = await import("./restPersonKey.indexes.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const store = await import("#lib/server/settingsStore.ts");
const route = await import("../../../routes/api/v2/user/settings/+server");

let a: import("./restPersonKey.testHelpers.ts").Person;
let b: typeof a;

beforeAll(async () => {
	await dbm.ready;
	await indexesReady("settings", "userId_1");
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
});
afterEach(async () => {
	await h.disableRekey();
	await dbm.collections.settings.deleteMany({});
});

const post = (user: typeof a, body: Record<string, unknown>) =>
	route.POST({
		locals: h.localsOf(user),
		request: new Request("http://x", { method: "POST", body: JSON.stringify(body) }),
		getClientAddress: () => "127.0.0.1",
	} as never);

const rows = () =>
	dbm.collections.settings
		.find({}, { projection: { _id: 0, userId: 1, globalSystemPrompt: 1 } })
		.toArray();

describe("settings", () => {
	it("keeps the ObjectId owner while the re-key is off", async () => {
		h.switchOffRekey();
		await post(a, { globalSystemPrompt: "one" });
		await post(a, { globalSystemPrompt: "two" });
		expect(await rows()).toEqual([{ userId: a._id, globalSystemPrompt: "two" }]);
	});

	it("writes the person key, re-keying the old row it touches", async () => {
		await post(a, { globalSystemPrompt: "old" });
		await h.enableRekey();
		await post(a, { globalSystemPrompt: "new" });
		await post(b, { globalSystemPrompt: "theirs" });
		expect(await rows()).toEqual([
			{ userId: "gw-a", globalSystemPrompt: "new" },
			{ userId: "gw-b", globalSystemPrompt: "theirs" },
		]);
		expect((await store.findSettings({ userId: a._id }))?.globalSystemPrompt).toBe("new");
	});

	it("prefers the row under the person key when both exist, without a duplicate key", async () => {
		await dbm.collections.settings.insertOne({ userId: a._id, globalSystemPrompt: "old" } as never);
		await dbm.collections.settings.insertOne({
			userId: a.gatewayUserId,
			globalSystemPrompt: "keyed",
		} as never);
		await h.enableRekey();
		expect((await store.findSettings({ userId: a._id }))?.globalSystemPrompt).toBe("keyed");
		await post(a, { globalSystemPrompt: "new" });
		expect(await rows()).toEqual([
			{ userId: a._id, globalSystemPrompt: "old" },
			{ userId: "gw-a", globalSystemPrompt: "new" },
		]);
	});

	it("never matches another user's row, and erases, counts and merges both keys", async () => {
		await h.enableRekey();
		for (const userId of [a._id, a.gatewayUserId, b.gatewayUserId]) {
			await dbm.collections.settings.insertOne({ userId } as never);
		}
		const entry = h.entryFor("settings");
		expect(await entry.count?.(a._id, h.NO_CONVERSATIONS)).toBe(2);
		expect(await entry.merge(a._id, b._id)).toBe(2);
		expect(await rows()).toEqual([{ userId: "gw-b" }]);
		expect(await store.findSettings({ userId: a._id })).toBeNull();
		expect(await entry.erase(b._id, h.NO_CONVERSATIONS)).toBe(1);
	});

	it("moves a session's row to the account that signed in, keeping one it already has", async () => {
		await h.enableRekey();
		await dbm.collections.settings.insertOne({
			sessionId: "s1",
			globalSystemPrompt: "anon",
		} as never);
		await store.adoptSettings(a._id, "s1");
		expect(await rows()).toEqual([{ userId: "gw-a", globalSystemPrompt: "anon" }]);
		await dbm.collections.settings.insertOne({ sessionId: "s2", globalSystemPrompt: "x" } as never);
		await store.adoptSettings(a._id, "s2");
		expect(await rows()).toEqual([{ userId: "gw-a", globalSystemPrompt: "anon" }]);
	});
});
