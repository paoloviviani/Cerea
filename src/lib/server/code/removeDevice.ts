/**
 * Removing one of a person's own computers, the same way from the sidebar (Computers)
 * (`/api/v2/code/devices`) and from Resources > Local connectors
 * (`/api/v2/local-connectors/machines/[id]`). Each route keeps its own gate and decides what it
 * may remove; this does the removing.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { dropPairingCodes } from "#lib/server/code/pairingCodes.ts";
import { dropMachineConnection, liveMachineToken } from "#lib/server/code/machines.ts";
import { endDeviceSignIn, markSignInRemoved } from "#lib/server/code/endSignIn.ts";
import { dropDeviceRemovals } from "#lib/server/code/sessionRemovals.ts";
import { disableSchedulesForDevice } from "#lib/server/code/scheduleAgentExecutor.ts";
import { dropDeviceStepRestores } from "#lib/server/code/scheduleStepRestore.ts";
import { deleteCodeDeviceAttachments } from "#lib/server/codeAttachments.ts";
import { resetLocalListCache } from "#lib/server/mcp/local.ts";
import { onDeviceRemoved } from "#lib/server/transfer/deviceRemoval.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { logger } from "#lib/server/logger.ts";

export type RemoveDeviceResult =
	{ ok: true } | { ok: false; reason: "not_found" | "cloud_environment" };

/**
 * `not_found` when the id is not one of this user's computers: nothing is touched then.
 * `refuseCloud` answers `cloud_environment` for a cloud environment's computer and leaves it, for a
 * caller that does not remove the container with it.
 */
export async function removeOwnedDevice(
	userId: ObjectId,
	deviceId: string,
	{ refuseCloud = false }: { refuseCloud?: boolean } = {}
): Promise<RemoveDeviceResult> {
	if (!ObjectId.isValid(deviceId)) return { ok: false, reason: "not_found" };
	const owned = { _id: new ObjectId(deviceId), userId: await ownerFilterValue(userId) };
	if (refuseCloud) {
		const device = await collections.codeDevices.findOne(owned);
		if (device?.cloudEnvironmentId) return { ok: false, reason: "cloud_environment" };
	}
	// The row stays as a tombstone (PROTOCOL.md §4): deleting it would let the same machine id
	// pair again by itself on its next connect. A row the gateway revoked (`revokedAt`) is listed
	// with its re-enroll banner; clearing the mark makes it the same hidden tombstone.
	const device = await collections.codeDevices.findOneAndUpdate(owned, {
		$set: { status: "revoked", updatedAt: new Date() },
		$unset: {
			revokedAt: "",
			revokedReason: "",
			browserDefault: "",
			browserDefaultAt: "",
			mcpServers: "",
			mcpServersAt: "",
		},
	});
	if (!device) return { ok: false, reason: "not_found" };
	// A code the removed computer's user still holds, or left on it, must not pair it again under a
	// new machine id. After the tombstone; a hello that took its code before this may still finish.
	await dropPairingCodes(userId).catch((err) =>
		logger.error({ err, deviceId }, "failed to drop pairing codes after a removal")
	);
	// Read before the link is dropped. A cloud environment's link holds a token of Cerea's own.
	const liveToken = device.cloudEnvironmentId ? undefined : liveMachineToken(deviceId);
	await markSignInRemoved(device, liveToken).catch((err) =>
		logger.error({ err, deviceId }, "failed to refuse a removed device's tokens")
	);
	// After the tombstone: a reconnect that follows the drop finds the row revoked.
	resetLocalListCache(deviceId);
	dropMachineConnection(deviceId, 4403, "revoked by owner");
	// Clean-up runs behind the response: the row is already tombstoned, and the person's click
	// must not wait on GridFS, the scheduler or the identity provider. A failure is logged, not
	// surfaced.
	void endDeviceSignIn(device, liveToken).catch((err) =>
		logger.error({ err, deviceId }, "failed to end a removed device's sign-in")
	);
	// What the device's sessions were sent goes with it: nothing could authorize reading it again.
	void deleteCodeDeviceAttachments(deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to delete a revoked device's attachments")
	);
	// Nothing is left to delete on a computer that is gone.
	void dropDeviceRemovals(deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to drop a revoked device's queued deletions")
	);
	void dropDeviceStepRestores(deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to drop a revoked device's schedule restores")
	);
	// Its transfer tickets stop working and the files kept for its sessions go (ADR 0152).
	void onDeviceRemoved(userId, deviceId);
	// A schedule pointed at it would only fail at its next run: switch it off now.
	void disableSchedulesForDevice(userId, deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to switch off a revoked device's schedules")
	);
	return { ok: true };
}
