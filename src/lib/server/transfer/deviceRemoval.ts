import type { OwnerKey } from "#lib/types/OwnerKey.ts";

import { logger } from "#lib/server/logger.ts";
import { deleteDeviceScopes } from "./fileRegistry";
import { revokeDeviceTickets } from "./tickets";

/**
 * A machine was unpaired or removed (ADR 0152): its transfer tickets stop working now and the
 * files kept for its sessions are deleted with their blobs. Runs behind the response, so a failure
 * is logged, never surfaced; the daily agent-session sweep deletes the files of any machine whose
 * row is gone or revoked, so a failure here (or a revoked machine, which only loses its tickets
 * at once) is collected there.
 */
export async function onDeviceRemoved(userId: OwnerKey, deviceId: string): Promise<void> {
	await revokeDeviceTickets(deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to revoke a removed device's transfer tickets")
	);
	await deleteDeviceScopes(userId, deviceId).catch((err) =>
		logger.error({ err, deviceId }, "failed to delete a removed device's kept files")
	);
}
