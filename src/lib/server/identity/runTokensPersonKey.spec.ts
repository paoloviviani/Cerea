/**
 * The run tool token (ADR 0166) under ADR 0161: a credential, so its owner check must hold whichever
 * key the token and the machine are stored under, and a revocation must reach both.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const tokens = await import("#lib/server/runTools/runToken.ts");
const { runCallerFor } = await import("#lib/server/code/agentRunTools.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
});
afterEach(async () => {
	await h.disableRekey();
	await dbm.collections.codeRunTokens.deleteMany({});
	await dbm.collections.codeDevices.deleteMany({});
});

async function device(userId: ObjectId | string): Promise<string> {
	const _id = new ObjectId();
	await dbm.collections.codeDevices.insertOne({
		_id,
		userId,
		machineId: `m-${_id}`,
		status: "paired",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id.toString();
}

const mint = (userId: ObjectId | string, deviceId: string, sessionId = "s1") =>
	tokens.mintRunToken({ userId, deviceId, sessionId, rootSessionId: sessionId });

const owners = async () =>
	(await dbm.collections.codeRunTokens.find().toArray()).map((r) => r.userId);

describe("with the re-key off", () => {
	beforeEach(() => h.switchOffRekey());

	it("stores the account id, answers the call as it, and revokes only the user's", async () => {
		const dev = await device(a._id);
		const minted = await mint(a._id, dev);
		expect(await owners()).toEqual([a._id]);
		expect((await runCallerFor(minted.token, minted.runId))?.userId).toEqual(a._id);
		await tokens.revokeRunTokens(b._id);
		expect(await owners()).toHaveLength(1);
		await tokens.revokeRunTokens(a._id);
		expect(await owners()).toEqual([]);
	});
});

describe.each(["running", "done"])("with the re-key on (%s)", (state) => {
	beforeEach(async () => {
		await h.enableRekey();
		if (state === "done") await h.finishRekey();
	});

	it("stores a new token under the person key and answers the call as the account", async () => {
		const dev = await device(a.gatewayUserId);
		const minted = await mint(a._id, dev);
		expect(await owners()).toEqual(["gw-a"]);
		expect((await runCallerFor(minted.token, minted.runId))?.userId).toEqual(a._id);
	});

	it.each([
		["the token old, the machine re-keyed", "_id", "gatewayUserId"],
		["the token re-keyed, the machine old", "gatewayUserId", "_id"],
	] as const)("accepts %s", async (_name, tokenKey, deviceKey) => {
		const dev = await device(a[deviceKey]);
		const minted = await mint(a._id, dev);
		await dbm.collections.codeRunTokens.updateMany({}, { $set: { userId: a[tokenKey] } });
		expect((await runCallerFor(minted.token, minted.runId))?.userId).toEqual(a._id);
	});

	it("refuses a token on another user's machine, under either key", async () => {
		for (const owner of [b._id, b.gatewayUserId]) {
			const dev = await device(owner);
			const minted = await mint(a._id, dev);
			expect(await runCallerFor(minted.token, minted.runId)).toBeNull();
		}
	});

	it("keeps one older token of the session, counting both keys", async () => {
		const dev = await device(a.gatewayUserId);
		await mint(a._id, dev);
		await dbm.collections.codeRunTokens.updateMany({}, { $set: { userId: a._id } });
		await mint(a._id, dev);
		await mint(a._id, dev);
		expect(await owners()).toEqual(["gw-a", "gw-a"]);
	});

	it("keeps one older token when minted by person key beside one under the account id", async () => {
		const dev = await device(a.gatewayUserId);
		await mint(a._id, dev);
		await mint(a._id, dev);
		await dbm.collections.codeRunTokens.updateMany({}, { $set: { userId: a._id } });
		await mint(a.gatewayUserId, dev);
		expect((await owners()).map(String).sort()).toEqual([String(a._id), "gw-a"].sort());
	});

	it("revokes, counts, erases and merges under both keys, never another user's", async () => {
		const entry = h.entryFor("codeRunTokens");
		const seed = async () => {
			await dbm.collections.codeRunTokens.deleteMany({});
			for (const owner of [a._id, a.gatewayUserId, b._id, b.gatewayUserId]) {
				await mint(owner, "dev", `s-${owner}`);
				await dbm.collections.codeRunTokens.updateOne(
					{ sessionId: `s-${owner}` },
					{ $set: { userId: owner } }
				);
			}
		};
		const left = async () => (await owners()).map(String).sort();
		const onlyB = [b._id.toString(), "gw-b"].sort();

		await seed();
		await tokens.revokeRunTokens(a._id, { deviceId: "dev", sessionId: `s-${a._id}` });
		await tokens.revokeRunTokens(a._id, { deviceId: "dev", sessionId: "s-gw-a" });
		expect(await left()).toEqual(onlyB);

		await seed();
		await tokens.revokeRunTokens(a.gatewayUserId);
		expect(await left()).toEqual(onlyB);

		await seed();
		await tokens.revokeRunTokens(a._id);
		expect(await left()).toEqual(onlyB);

		await seed();
		expect(await entry.count?.(a._id, h.NO_CONVERSATIONS)).toBe(2);
		expect(await entry.erase(a._id, h.NO_CONVERSATIONS)).toBe(2);
		expect(await left()).toEqual(onlyB);

		await seed();
		expect(await entry.merge(a._id, b._id)).toBe(2);
		expect(await left()).toEqual(onlyB);
	});
});
