/**
 * ADR 0161: the prompt origins tell the reviewer which messages are the user's own words, so with
 * the re-key on they are read under both of a user's keys and never under another's.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const h = await import("#lib/server/identity/restPersonKey.testHelpers.ts");
const origins = await import("./messageOrigins.ts");

type Person = import("#lib/server/identity/restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

const where = (userId: ObjectId | string, sessionId = "s1") => ({
	userId,
	deviceId: "d1",
	sessionId,
});

/** The records among `ids`, without the send's time: what the specs below compare. */
const originsOf = async (u: ObjectId, deviceId: string, sessionId: string, ids: string[]) => {
	const { records } = await origins.sessionOrigins(u, deviceId, sessionId);
	return new Map(
		ids.flatMap((id) => {
			const found = records.get(id);
			if (!found) return [];
			const rest = { ...found };
			delete rest.at;
			return [[id, rest]];
		})
	);
};

/** A row as it was stored before this write path saw the person key. */
const seed = (userId: ObjectId | string, clientMessageId: string, extra: object = {}) =>
	dbm.collections.codeMessageOrigins.insertOne({
		_id: new ObjectId(),
		...where(userId),
		clientMessageId,
		origin: "typed",
		at: new Date(Date.now() - 60_000),
		...extra,
	} as never);

const stored = async () =>
	(await dbm.collections.codeMessageOrigins.find({}).toArray()).map(
		(r) => `${r.sessionId}:${r.clientMessageId}:${r.userId.toString()}:${r.origin}`
	);

beforeAll(async () => {
	await dbm.ready;
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
});
afterEach(async () => {
	await h.disableRekey();
	await dbm.collections.codeMessageOrigins.deleteMany({});
});

describe("with the re-key off", () => {
	beforeEach(() => h.switchOffRekey());

	it("writes and reads the ObjectId alone", async () => {
		await origins.recordPromptOrigin(where(a._id), "m1", { origin: "typed" });
		await seed(a.gatewayUserId, "m2");
		const [row] = await dbm.collections.codeMessageOrigins
			.find({ clientMessageId: "m1" })
			.toArray();
		expect(row.userId).toStrictEqual(a._id);
		const found = await originsOf(a._id, "d1", "s1", ["m1", "m2"]);
		expect([...found.keys()]).toEqual(["m1"]);
		await origins.deleteSessionOrigins(a._id, "d1", "s1");
		expect(await stored()).toEqual(["s1:m2:gw-a:typed"]);
	});
});

describe("with the re-key on", () => {
	beforeEach(() => h.enableRekey());

	it("writes the person key, re-keying an old row, and reads either", async () => {
		await seed(a._id, "old");
		await seed(a._id, "resent");
		await origins.recordPromptOrigin(where(a._id), "new", { origin: "typed" });
		await origins.recordPromptOrigin(where(a._id), "resent", { origin: "command" });
		expect((await stored()).sort()).toEqual([
			`s1:new:gw-a:typed`,
			`s1:old:${a._id}:typed`,
			`s1:resent:gw-a:command`,
		]);
		const found = await originsOf(a._id, "d1", "s1", ["old", "new", "resent"]);
		expect(found.size).toBe(3);
		expect(found.get("resent")?.origin).toBe("command");
	});

	it("takes the newest record where both keys hold one message", async () => {
		await seed(a.gatewayUserId, "m1", { origin: "schedule-model", at: new Date() });
		await seed(a._id, "m1");
		const found = await originsOf(a._id, "d1", "s1", ["m1"]);
		expect(found.get("m1")?.origin).toBe("schedule-model");
		await origins.recordPromptOrigin(where(a._id), "m1", { origin: "typed" });
		expect((await stored()).sort()).toEqual([`s1:m1:${a._id}:typed`, "s1:m1:gw-a:typed"]);
	});

	it("does not name a chat from a record a newer one replaced", async () => {
		const older = new ObjectId();
		await seed(a._id, "m1", { origin: "chat", conversationId: older, at: new Date(1) });
		await seed(a.gatewayUserId, "m1", { origin: "typed", at: new Date(2) });
		expect(await origins.lastChatOf(a._id, "d1", "s1")).toBeNull();
		const conversationId = new ObjectId();
		await seed(a._id, "m2", { origin: "chat", conversationId, at: new Date(0) });
		expect((await origins.lastChatOf(a._id, "d1", "s1"))?.conversationId).toStrictEqual(
			conversationId
		);
	});

	it("never shows, copies or deletes another user's, whatever the ids", async () => {
		const conversationId = new ObjectId();
		for (const owner of [b._id, b.gatewayUserId]) {
			await seed(owner, `theirs-${typeof owner}`, { origin: "chat", conversationId });
		}
		const ids = ["theirs-object", "theirs-string"];
		expect((await originsOf(a._id, "d1", "s1", ids)).size).toBe(0);
		expect(await origins.lastChatOf(a._id, "d1", "s1")).toBeNull();
		expect(await origins.copySessionOrigins(a._id, "d1", "s1", "fork")).toBe(0);
		await origins.deleteSessionOrigins(a._id, "d1", "s1");
		expect(await dbm.collections.codeMessageOrigins.countDocuments({})).toBe(2);
		expect((await originsOf(b._id, "d1", "s1", ids)).size).toBe(2);
	});

	it("copies and deletes a session's records under both keys", async () => {
		const conversationId = new ObjectId();
		await seed(a._id, "m1");
		await seed(a.gatewayUserId, "m2", { origin: "chat", conversationId });
		await origins.recordPromptOrigin(where(a._id, "fork"), "m1", { origin: "schedule" });
		expect((await origins.lastChatOf(a._id, "d1", "s1"))?.conversationId).toStrictEqual(
			conversationId
		);
		expect(await origins.copySessionOrigins(a._id, "d1", "s1", "fork")).toBe(2);
		const fork = await originsOf(a._id, "d1", "fork", ["m1", "m2"]);
		expect([fork.get("m1")?.origin, fork.get("m2")?.origin]).toEqual(["schedule", "chat"]);
		expect(await dbm.collections.codeMessageOrigins.countDocuments({ sessionId: "fork" })).toBe(2);
		await origins.deleteSessionOrigins(a._id, "d1", "s1");
		expect(await dbm.collections.codeMessageOrigins.countDocuments({ sessionId: "s1" })).toBe(0);
	});

	it("merges and erases both keys", async () => {
		await seed(a._id, "m1");
		await seed(a.gatewayUserId, "m2");
		await seed(b.gatewayUserId, "m3");
		const entry = h.entryFor("codeMessageOrigins");
		const target = await h.seedUser("gw-target");
		expect(await entry.merge(a._id, target._id)).toBe(2);
		expect((await originsOf(target._id, "d1", "s1", ["m1", "m2", "m3"])).size).toBe(2);
		expect(await entry.erase(target._id, h.NO_CONVERSATIONS)).toBe(2);
		expect(await stored()).toEqual(["s1:m3:gw-b:typed"]);
	});
});
