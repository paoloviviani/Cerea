/**
 * Approving a connectors machine, and removing a computer (ADR 0102).
 *
 * The same human approval `/code` asks of a coding-agent machine (review C2): a machine that
 * connects with a valid bearer only reaches `pending`, and nothing it offers reaches a chat
 * until the person confirms it here. The same sign-in freshness applies, since approving a
 * machine lets it put tools in front of the model. Approving a machine that is not the caller's,
 * or not a connectors machine, is a 404.
 *
 * Removing takes any of the caller's own computers, one that runs coding agents included, the
 * same way the Agents sidebar does (`code/removeDevice.ts`). Only a cloud environment's computer
 * is refused: it is deleted from the Agents sidebar together with its container.
 */

import { error, json, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { requireLocalConnectors } from "#lib/server/localConnectors.ts";
import { notifyDevicePaired } from "#lib/server/code/machines.ts";
import { removeOwnedDevice } from "#lib/server/code/removeDevice.ts";
import { sessionAuthFresh } from "#lib/server/code/stepUp.ts";
import { machineMode } from "#lib/types/machineProtocol.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

async function ownedMachine(userId: ObjectId, id: string) {
	if (!ObjectId.isValid(id)) error(404, "No such computer.");
	const device = await collections.codeDevices.findOne({
		_id: new ObjectId(id),
		userId: await ownerFilterValue(userId),
	});
	if (!device || device.status === "revoked") error(404, "No such computer.");
	return device;
}

async function ownedConnectorsMachine(userId: ObjectId, id: string) {
	const device = await ownedMachine(userId, id);
	if (machineMode(device.machine) !== "connectors") error(404, "No such computer.");
	return device;
}

const patch = z.object({ action: z.literal("confirm") });

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	const { userId } = requireLocalConnectors(locals);
	const parsed = patch.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Expected { action: 'confirm' }.");
	const device = await ownedConnectorsMachine(userId, params.id ?? "");
	if (device.status !== "pending") error(409, "That computer is not waiting for approval.");
	if (!locals.sessionId || !(await sessionAuthFresh(locals.sessionId))) {
		return json(
			{ code: "reauth_required", message: "Your sign-in is older than 7 days. Sign in again." },
			{ status: 401, headers: { "Cache-Control": "no-store" } }
		);
	}

	const now = new Date();
	// Pinned to a pending connectors row: a row a hello just changed to an agent machine is not
	// paired by this click, and its live link is not flipped.
	const confirmed = await collections.codeDevices.updateOne(
		{ _id: device._id, status: "pending", "machine.mode": "connectors" },
		{ $set: { status: "paired", pairedAt: now, pairedVia: "approve", updatedAt: now } }
	);
	if (confirmed.modifiedCount !== 1) error(409, "That computer is not waiting for approval.");
	notifyDevicePaired(device._id.toString(), "connectors");
	return json({ confirmed: true });
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	const { userId } = requireLocalConnectors(locals);
	const device = await ownedMachine(userId, params.id ?? "");
	const removed = await removeOwnedDevice(userId, device._id.toString(), { refuseCloud: true });
	if (!removed.ok) {
		if (removed.reason === "cloud_environment") {
			error(409, "This is a cloud environment. Delete it from the Agents sidebar.");
		}
		error(404, "No such computer.");
	}
	return json({ revoked: true });
};
