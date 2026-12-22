import { describe, expect, it, beforeAll } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import { mongoLeaseStore } from "./lease";

await ready;
beforeAll(() => {
	process.env.CHAT_SECRET_KEY = "test-secret-for-browser-keys";
});

const userId = new ObjectId();

async function device(
	status = "paired",
	owner = userId,
	machine: unknown = { mode: "connectors" }
) {
	const _id = new ObjectId();
	await collections.codeDevices.insertOne({
		_id,
		userId: owner,
		machineId: `m-${_id}`,
		name: "Laptop",
		status,
		sub: "s",
		iss: "i",
		backends: [],
		policy: {},
		machine,
		credentialState: { state: "ok" },
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id.toString();
}

describe("the per-device lease (ML3)", () => {
	it("lets one task hold a machine, and frees it on release", async () => {
		const id = await device();
		const first = await mongoLeaseStore.acquire(id, userId, "task-1");
		expect(first).not.toBeNull();
		expect(await mongoLeaseStore.acquire(id, userId, "task-2")).toBeNull();
		await first?.release();
		const second = await mongoLeaseStore.acquire(id, userId, "task-3");
		expect(second).not.toBeNull();
		await second?.release();
	});

	it("keeps the lease as { holder, until } on the device row, and leaves no field behind once released", async () => {
		// localConnectors reads `browserLease.until.getTime()`: an emptied sub-document would break it.
		const id = await device();
		const held = await mongoLeaseStore.acquire(id, userId, "task-1");
		const row = (await collections.codeDevices.findOne({ _id: new ObjectId(id) })) as {
			browserLease?: { holder: string; until: Date };
		};
		expect(row.browserLease?.holder).toBe("task-1");
		expect(row.browserLease?.until.getTime()).toBeGreaterThan(Date.now() + 30_000);
		await held?.release();
		const after = await collections.codeDevices.findOne({ _id: new ObjectId(id) });
		expect(after && "browserLease" in after).toBe(false);
	});

	it("is taken by one of two tasks that start together", async () => {
		const id = await device();
		const results = await Promise.all([
			mongoLeaseStore.acquire(id, userId, "a"),
			mongoLeaseStore.acquire(id, userId, "b"),
		]);
		expect(results.filter(Boolean)).toHaveLength(1);
		await Promise.all(results.map((l) => l?.release()));
	});

	it("frees a machine whose holder crashed, once the lease has run out", async () => {
		const id = await device();
		await mongoLeaseStore.acquire(id, userId, "crashed");
		await collections.codeDevices.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "browserLease.until": new Date(Date.now() - 1000) } }
		);
		const next = await mongoLeaseStore.acquire(id, userId, "next");
		expect(next).not.toBeNull();
		await next?.release();
	});

	it("check() is true while held, false once another task holds it or the row ran out", async () => {
		const id = await device();
		const lease = await mongoLeaseStore.acquire(id, userId, "mine");
		expect(await lease?.check()).toBe(true);
		await collections.codeDevices.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "browserLease.until": new Date(Date.now() - 1000) } }
		);
		expect(await lease?.check()).toBe(false);
		await collections.codeDevices.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { browserLease: { holder: "someone-else", until: new Date(Date.now() + 60_000) } } }
		);
		expect(await lease?.check()).toBe(false);
		await lease?.release();
	});

	it("check() is false when renewal has failed for longer than the TTL", async () => {
		const id = await device();
		const lease = await mongoLeaseStore.acquire(id, userId, "slow");
		expect(await lease?.check()).toBe(true);
		const real = Date.now;
		Date.now = () => real() + 61_000;
		try {
			expect(await lease?.check()).toBe(false);
		} finally {
			Date.now = real;
			await lease?.release();
		}
	});

	it("is not taken on somebody else's device, and a late release by a stale holder frees nothing", async () => {
		const other = await device("paired", new ObjectId());
		expect(await mongoLeaseStore.acquire(other, userId, "x")).toBeNull();
		const id = await device();
		const old = await mongoLeaseStore.acquire(id, userId, "old");
		await collections.codeDevices.updateOne(
			{ _id: new ObjectId(id) },
			{ $set: { "browserLease.until": new Date(Date.now() - 1000) } }
		);
		const fresh = await mongoLeaseStore.acquire(id, userId, "fresh");
		await old?.release();
		expect(await mongoLeaseStore.acquire(id, userId, "third")).toBeNull();
		await fresh?.release();
	});
});
