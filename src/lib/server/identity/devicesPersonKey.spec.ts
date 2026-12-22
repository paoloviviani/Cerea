/**
 * ADR 0161 step 1, `codeDevices` and the connector collections: rows under either key, off and on.
 * Pairing, listing, confirming and removing a machine; the connector switches, keys, per-session
 * choices and review marks.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/identity/gatewayLogin.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayLogin.ts")>()),
	isGatewayPreset: () => true,
}));

vi.mock("#lib/server/codeDevices.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeDevices.ts")>()),
	requireCodeAgents: vi.fn(async () => {}),
}));
vi.mock("#lib/server/code/machines.ts", async (original) => ({
	...(await original<typeof import("#lib/server/code/machines.ts")>()),
	dropMachineConnection: vi.fn(),
	notifyDevicePaired: vi.fn(),
}));

const dbm = await import("#lib/server/database.ts");
const { indexesReady } = await import("./restPersonKey.indexes.ts");
const h = await import("./restPersonKey.testHelpers.ts");
const devices = await import("#lib/server/codeDevices.ts");
const choice = await import("#lib/server/browser/machineChoice.ts");
const modes = await import("#lib/server/mcp/deploymentModes.ts");
const userKeys = await import("#lib/server/mcp/userKeys.ts");
const connectors = await import("#lib/server/mcp/connectors.ts");
const marks = await import("#lib/server/code/reviewMarks.ts");
const lists = await import("#lib/server/code/sessionConnectors.ts");
const route = await import("../../../routes/api/v2/code/devices/+server.ts");

type Person = import("./restPersonKey.testHelpers.ts").Person;
let a: Person;
let b: Person;

const COLLECTIONS = [
	"codeDevices",
	"connectorSwitches",
	"mcpConnectors",
	"mcpTokens",
	"codeReviewMarks",
	"codeSessionConnectors",
] as const;

beforeAll(async () => {
	await dbm.ready;
	await indexesReady("connectorSwitches", "userId_1");
	await indexesReady("mcpTokens", "connectorId_1_userId_1");
	await indexesReady("codeReviewMarks", "userId_1_deviceId_1_sessionId_1_turn_1_path_1");
}, 60_000);
beforeEach(async () => {
	a = await h.seedUser("gw-a");
	b = await h.seedUser("gw-b");
});
afterEach(async () => {
	await h.disableRekey();
	for (const c of COLLECTIONS) await dbm.collections[c].deleteMany({});
});

async function seedDevice(userId: ObjectId | string, name: string) {
	const _id = new ObjectId();
	await dbm.collections.codeDevices.insertOne({
		_id,
		userId,
		machineId: name,
		name,
		status: "paired",
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

describe("codeDevices", () => {
	it("looks only under the ObjectId while the re-key is off", async () => {
		h.switchOffRekey();
		await seedDevice(a._id, "old");
		await seedDevice(a.gatewayUserId, "keyed");
		expect((await devices.listDevices(h.localsOf(a))).map((d) => d.name)).toEqual(["old"]);
	});

	it("lists, opens and defaults a machine under either key, never another user's", async () => {
		const old = await seedDevice(a._id, "old");
		const keyed = await seedDevice(a.gatewayUserId, "keyed");
		await seedDevice(b.gatewayUserId, "theirs");
		await h.enableRekey();
		const names = (await devices.listDevices(h.localsOf(a))).map((d) => d.name);
		expect(names.sort()).toEqual(["keyed", "old"]);
		for (const id of [old, keyed]) {
			const found = await devices.getPairedDevice(h.localsOf(a), id.toString());
			expect(found._id.equals(id)).toBe(true);
			await expect(devices.getOwnedDevice(h.localsOf(b), id.toString())).rejects.toMatchObject({
				status: 404,
			});
		}
		await choice.setDefaultDevice(a._id, old.toString());
		await choice.setDefaultDevice(a._id, keyed.toString());
		const defaults = await dbm.collections.codeDevices.find({ browserDefault: true }).toArray();
		expect(defaults.map((d) => d.name)).toEqual(["keyed"]);
	});

	it("confirms and revokes a machine stored under either key, only for its owner", async () => {
		await h.enableRekey();
		const call = (method: "PATCH" | "DELETE", user: Person, id: ObjectId) =>
			route[method]({
				locals: h.localsOf(user),
				url: new URL(`http://localhost/api/v2/code/devices?id=${id}`),
				request: new Request("http://localhost/x", {
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action: "confirm" }),
				}),
			} as never);
		for (const key of [a._id, a.gatewayUserId]) {
			const id = await seedDevice(key, String(key));
			await dbm.collections.codeDevices.updateOne({ _id: id }, { $set: { status: "pending" } });
			await expect(call("PATCH", b, id)).rejects.toMatchObject({ status: 404 });
			await expect(call("DELETE", b, id)).rejects.toMatchObject({ status: 404 });
			expect((await call("PATCH", a, id)).status).toBe(200);
			expect((await call("DELETE", a, id)).status).toBe(200);
			expect((await dbm.collections.codeDevices.findOne({ _id: id }))?.status).toBe("revoked");
		}
	});

	it("erases, counts and merges both keys", async () => {
		await h.enableRekey();
		await seedDevice(a._id, "old");
		await seedDevice(a.gatewayUserId, "keyed");
		await seedDevice(b.gatewayUserId, "theirs");
		const entry = h.entryFor("codeDevices");
		expect(await entry.count?.(a._id, h.NO_CONVERSATIONS)).toBe(2);
		expect(await entry.merge(a._id, b._id)).toBe(2);
		expect(await dbm.collections.codeDevices.countDocuments({ userId: "gw-b" })).toBe(3);
		expect(await entry.erase(b._id, h.NO_CONVERSATIONS)).toBe(3);
	});
});

describe("connectors", () => {
	it("keeps one row of switches, re-keyed by being written, without a duplicate key", async () => {
		h.switchOffRekey();
		await modes.setSwitch(a._id, "base:x", false);
		expect((await dbm.collections.connectorSwitches.findOne({}))?.userId).toEqual(a._id);
		await h.enableRekey();
		await modes.setSwitch(a._id, "base:y", false);
		const rows = await dbm.collections.connectorSwitches.find({}).toArray();
		expect(rows.map((r) => [r.userId, r.off])).toEqual([["gw-a", ["base:x", "base:y"]]]);
		await dbm.collections.connectorSwitches.insertOne({ userId: a._id, off: ["base:z"] } as never);
		await modes.setSwitch(a._id, "base:w", false);
		expect((await modes.loadSwitches(a._id)).off.has("base:w")).toBe(true);
		expect((await modes.loadSwitches(b._id)).off.size).toBe(0);
	});

	it("uses a user's own connector and key under either key, never another user's", async () => {
		const connector = {
			_id: new ObjectId(),
			userId: a._id,
			scope: "user",
			name: "c",
			url: "http://x",
			auth: "user-key",
		};
		await dbm.collections.mcpConnectors.insertOne(connector as never);
		await userKeys.storeUserKey(connector as never, a._id, "one");
		await h.enableRekey();
		const id = connector._id.toString();
		expect(await connectors.ownedBy(id, a._id)).not.toBeNull();
		expect(await connectors.ownedBy(id, b._id)).toBeNull();
		expect(await connectors.usableBy(id, b._id)).toBeNull();
		await userKeys.storeUserKey(connector as never, a._id, "two");
		const tokens = await dbm.collections.mcpTokens.find({}).toArray();
		expect(tokens.map((t) => t.userId)).toEqual(["gw-a"]);
	});

	it("reads and saves review marks under both keys, the person key's first", async () => {
		const input = {
			turn: "session",
			path: "f",
			pair: "p1",
			kept: true,
			deleted: false,
			keptHunks: [],
			reverted: [],
		};
		await marks.saveReviewMark(a._id, "d", "s", input);
		await h.enableRekey();
		expect((await marks.listReviewMarks(a._id, "d", "s", "session")).f.pair).toBe("p1");
		await marks.saveReviewMark(a.gatewayUserId, "d", "s", { ...input, pair: "p2" });
		const rows = await dbm.collections.codeReviewMarks.find({}).toArray();
		expect(rows.map((r) => [r.userId, r.pair])).toEqual([["gw-a", "p2"]]);
		expect(await marks.listReviewMarks(b._id, "d", "s", "session")).toEqual({});
		await marks.deleteSessionReviewMarks(a._id, "d", "s");
		expect(await dbm.collections.codeReviewMarks.countDocuments({})).toBe(0);
	});

	it("finds a user's connector list under either key and re-keys it on save", async () => {
		await lists.setUserList(a._id, { appsToo: false });
		await h.enableRekey();
		expect((await lists.getUserList(a._id)).appsToo).toBe(false);
		expect((await lists.getUserList(b._id)).appsToo).toBe(true);
		await lists.setUserList(a._id, { appsToo: true });
		const rows = await dbm.collections.codeSessionConnectors.find({}).toArray();
		expect(rows.map((r) => r.userId)).toEqual(["gw-a"]);
	});

	it.each([
		"mcpConnectors",
		"connectorSwitches",
		"codeSessionConnectors",
		"codeReviewMarks",
		"mcpTokens",
	] as const)("erases, counts and merges %s under both keys", async (name) => {
		await h.enableRekey();
		const rows = dbm.collections[name] as unknown as typeof dbm.collections.codeAudit;
		for (const userId of [a._id, a.gatewayUserId, b.gatewayUserId]) {
			const distinct = { connectorId: new ObjectId(), sessionId: new ObjectId().toString() };
			await rows.insertOne({ userId, ...distinct } as never);
		}
		const entry = h.entryFor(name);
		const target = await h.seedUser("gw-target");
		expect(await entry.count?.(a._id, h.NO_CONVERSATIONS)).toBe(2);
		// One row per user: moving the second onto the target drops it.
		const kept = name === "connectorSwitches" ? 1 : 2;
		expect(await entry.merge(a._id, target._id)).toBe(kept);
		expect(await entry.erase(target._id, h.NO_CONVERSATIONS)).toBe(kept);
		expect(await rows.countDocuments({})).toBe(1);
	});
});
