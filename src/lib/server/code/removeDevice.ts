/**
 * Removing one of a person's own computers, the same way from the Agents sidebar
 * (`/api/v2/code/devices`) and from Resources > Connectors
 * (`/api/v2/local-connectors/machines/[id]`). Each route keeps its own gate and decides what it
 * may remove; this does the removing.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { dropMachineConnection } from "#lib/server/code/machines.ts";
import { disableSchedulesForDevice } from "#lib/server/code/scheduleAgentExecutor.ts";
import { deleteCodeDeviceAttachments } from "#lib/server/codeAttachments.ts";
import { resetLocalListCache } from "#lib/server/mcp/local.ts";
import { onDeviceRemoved } from "#lib/server/transfer/deviceRemoval.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { logger } from "#lib/server/logger.ts";

/** False when the id is not one of this person's computers: nothing is touched then. */
export async function removeOwnedDevice(userId: ObjectId, objectId: ObjectId): Promise<boolean> {
	const deviceId = objectId.toHexString();
	// The row stays as a tombstone (PROTOCOL.md §4): deleting it would let the same machine id
	// pair again by itself on its next connect. A row the gateway revoked (`revokedAt`) is listed
	// with its re-enroll banner; clearing the mark makes it the same hidden tombstone.
	const result = await collections.codeDevices.updateOne(
		{ _id: objectId, userId: await ownerFilterValue(userId) },
		{
			$set: { status: "revoked", updatedAt: new Date() },
			$unset: {
				revokedAt: "",
				revokedReason: "",
				browserDefault: "",
				browserDefaultAt: "",
				mcpServers: "",
				mcpServersAt: "",
			},
		}
	);
	if (result.matchedCount === 0) return false;
	// After the tombstone: a reconnect that follows the drop finds the row revoked.
	resetLocalListCache(deviceId);
	dropMachineConnection(deviceId, 4403, "revoked by owner");
	// Clean-up runs behind the response: the row is already tombstoned, and the person's click
	// must not wait on GridFS or the scheduler. A failure is logged, not surfaced.
	// What the device's sessions were sent goes with it: nothing could authorize reading it again.
	void deleteCodeDeviceAttachments(deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to delete a revoked device's attachments")
	);
	// Its transfer tickets stop working and the files kept for its sessions go (ADR 0152).
	void onDeviceRemoved(userId, deviceId);
	// A schedule pointed at it would only fail at its next run: switch it off now.
	void disableSchedulesForDevice(userId, deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to switch off a revoked device's schedules")
	);
	return true;
}
