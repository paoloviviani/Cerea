/** Confirm holds to the kind of machine that was read, not the one it has turned into since. */
import { afterEach, describe, expect, it } from "vitest";
import { ObjectId } from "mongodb";
import { ready, collections } from "#lib/server/database.ts";
import { confirmPendingDevice } from "./deviceActions.ts";

await ready;

afterEach(async () => {
	await collections.codeDevices.deleteMany({});
});

async function waiting(mode: "agent" | "connectors") {
	const _id = new ObjectId();
	const now = new Date();
	await collections.codeDevices.insertOne({
		_id,
		userId: new ObjectId(),
		machineId: _id.toString(),
		name: "desk",
		status: "pending",
		machine: { mode, capabilities: {} },
		sub: "s",
		iss: "i",
		backends: [],
		createdAt: now,
		updatedAt: now,
	} as never);
	const row = await collections.codeDevices.findOne({ _id });
	if (!row) throw new Error("no row");
	return row;
}

describe("confirmPendingDevice", () => {
	it.each([
		["agent", "connectors"],
		["connectors", "agent"],
	] as const)("leaves a computer read as %s that became %s", async (read, now) => {
		const device = await waiting(read);
		await collections.codeDevices.updateOne({ _id: device._id }, { $set: { "machine.mode": now } });
		expect(await confirmPendingDevice(device)).toBe(false);
		expect((await collections.codeDevices.findOne({ _id: device._id }))?.status).toBe("pending");
	});
});
