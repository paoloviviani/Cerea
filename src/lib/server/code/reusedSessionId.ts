/**
 * goose gives a deleted session's id to the next new one. A session deleted outside Cerea leaves
 * its rows behind, so every place that creates a session calls this before writing any of its own.
 */
import { deleteSessionApprovals } from "#lib/server/code/approvalRecords.ts";
import { deleteSessionChats } from "#lib/server/code/panel/sessionChats.ts";
import { deleteSessionConnectors } from "#lib/server/code/sessionConnectors.ts";
import { forgetStepRestore } from "#lib/server/code/scheduleStepRestore.ts";
import { forgetQueuedRemoval } from "#lib/server/code/sessionRemovals.ts";
import { logger } from "#lib/server/logger.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/** Forgets the chat, the connector choice, the allowed commands, a step a scheduled run had to
 * put back and a waiting delete of an earlier session under a new session's id. */
export async function forgetEarlierSession(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string
): Promise<void> {
	await Promise.all([
		deleteSessionChats(userId, deviceId, sessionId),
		deleteSessionConnectors(userId, deviceId, sessionId),
		forgetQueuedRemoval(userId, deviceId, sessionId),
		deleteSessionApprovals(userId, deviceId, sessionId),
		forgetStepRestore(userId, deviceId, sessionId),
	]).catch((err) =>
		logger.error({ err, sessionId }, "failed to clear an earlier session's rows under this id")
	);
}
