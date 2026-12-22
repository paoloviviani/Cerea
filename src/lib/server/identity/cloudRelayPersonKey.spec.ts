/** ADR 0161 step 1, the cloud, audit, pairing and relay collections: rows under either key, off and on. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

const dbm = await import("#lib/server/database.ts");
const { indexesReady } = await import("./restPersonKey.indexes.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const pairing = await import("#lib/server/code/appPairing.ts");
const tickets = await import("#lib/server/code/relay/tickets.ts");
const limits = await import("#lib/server/code/relay/limits.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

const NAMES = [
	"cloudEnvTokens",
	"codeAudit",
	"codeAppPairings",
	"codeRelayTickets",
	"codeRelayLedger",
	"codeRelayEvents",
] as const;

beforeAll(async () => {
	await dbm.ready;
	await indexesReady("codeAppPairings", "userId_1_machineId_1");
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
});
afterEach(async () => {
	await h.disableRekey();
	for (const c of NAMES) await dbm.collections[c].deleteMany({});
	await dbm.collections.cloudEnvironments.deleteMany({});
});

describe("app pairing", () => {
	it("renews and uses up one record under either key, never another user's", async () => {
		h.switchOffRekey();
		await pairing.mintAppPairing(a._id, "machine-1234");
		expect((await dbm.collections.codeAppPairings.findOne({}))?.userId).toEqual(a._id);
		await h.enableRekey();
		expect(await pairing.consumeAppPairing(b._id, "machine-1234")).toBe(false);
		await pairing.mintAppPairing(a._id, "machine-1234");
		const rows = await dbm.collections.codeAppPairings.find({}).toArray();
		expect(rows.map((r) => r.userId)).toEqual(["gw-a"]);
		expect(await pairing.consumeAppPairing(a._id, "machine-1234")).toBe(true);
	});
});

describe("relay approvals and limits", () => {
	const ticket = (userId: ObjectId, requestId: string) =>
		tickets.recordTicket({
			userId,
			deviceId: "d",
			requestId,
			callerSessionId: "s",
			hash: "h",
			facts: { op: "send" } as never,
		});

	it("approves, rejects and clears a ticket written under either key, only for its owner", async () => {
		await ticket(a._id, "old");
		await h.enableRekey();
		expect((await ticket(a._id, "keyed")).userId).toBe("gw-a");
		for (const id of ["old", "keyed"]) {
			expect(await tickets.approveTicket(b._id, "d", id, "s", "h")).toBeNull();
		}
		expect((await tickets.approveTicket(a._id, "d", "old", "s", "h"))?.approvedBy).toBe("gw-a");
		expect(await tickets.deleteTicketsOf(b._id)).toBe(0);
		expect(await tickets.deleteTicketsOf(a._id)).toBe(2);
	});

	it("counts an owner's calls under both keys, never another user's", async () => {
		for (let i = 0; i < limits.LIMITS.asksPerOwnerPerHour; i++) {
			await dbm.collections.codeRelayEvents.insertOne({
				_id: new ObjectId(),
				kind: "ask",
				userId: i % 2 ? a._id : a.gatewayUserId,
				deviceId: "other",
				at: new Date(),
			});
		}
		await h.enableRekey();
		expect(await limits.askCapReason(a._id, "d")).not.toBeNull();
		expect(await limits.askCapReason(b._id, "d")).toBeNull();
	});
});

describe("erasure and merge", () => {
	it.each(NAMES)("covers both keys of %s", async (name) => {
		await h.enableRekey();
		const rows = dbm.collections[name] as unknown as typeof dbm.collections.codeAudit;
		for (const userId of [a._id, a.gatewayUserId, b.gatewayUserId]) {
			const distinct = new ObjectId().toString();
			await rows.insertOne({
				userId,
				deviceId: distinct,
				requestId: distinct,
				machineId: distinct,
				tokenHash: distinct,
			} as never);
		}
		const entry = h.entryFor(name);
		const target = await h.seedUser("gw-target");
		expect(await entry.count?.(a._id, h.NO_CONVERSATIONS)).toBe(2);
		if (name === "codeAudit") {
			expect(await entry.merge(a._id, target._id)).toBe(2);
			expect(await entry.erase(target._id, h.NO_CONVERSATIONS)).toBe(2);
		} else {
			// The stray's rows are dropped, not moved.
			expect(await entry.merge(a._id, target._id)).toBe(2);
		}
		expect(await rows.countDocuments({})).toBe(1);
		expect(await entry.erase(b._id, h.NO_CONVERSATIONS)).toBe(1);
	});
});
