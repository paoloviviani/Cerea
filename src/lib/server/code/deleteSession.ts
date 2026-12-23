/**
 * Deleting a coding-agent session, for good: the computer's copy (the transcript; files stay) and
 * what Cerea keeps for it. The one body behind the panel's delete route and the chat's
 * `agent_delete`.
 */
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { logger } from "#lib/server/logger.ts";
import { deleteSessionOrigins } from "#lib/server/code/messageOrigins.ts";
import { deleteSessionReviewMarks } from "#lib/server/code/reviewMarks.ts";
import { isSessionAlreadyGone } from "#lib/server/code/sessionRemoval.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { deleteAttachments } from "#lib/server/files/attachmentStore.ts";
import { revokeRunTokens } from "#lib/server/runTools/runToken.ts";
import { deleteScope } from "#lib/server/transfer/fileRegistry.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";

/**
 * Returns once the computer has confirmed: "deleted", or "gone" when it was not there any more.
 * Throws what the computer answered otherwise, and then nothing Cerea keeps is touched. `wait`
 * bounds the call to the computer.
 */
export async function deleteCodeSession(
	link: MachineLink,
	device: Pick<CodeDevice, "_id" | "userId">,
	sessionId: string,
	wait: <T>(call: Promise<T>) => Promise<T> = (call) => call
): Promise<"deleted" | "gone"> {
	let outcome: "deleted" | "gone" = "deleted";
	try {
		await wait(link.sessionDelete({ sessionId }));
	} catch (err) {
		if (!isSessionAlreadyGone(err)) throw err;
		outcome = "gone";
	}
	const deviceId = device._id.toHexString();
	await revokeRunTokens(device.userId, { deviceId, sessionId }).catch((err) =>
		logger.error({ err, sessionId }, "failed to revoke a deleted session's run tokens")
	);
	// The session is gone on the machine; what it was sent goes with it.
	await deleteAttachments(codeAttachmentKey(deviceId, sessionId)).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's attachments")
	);
	await deleteSessionReviewMarks(device.userId, deviceId, sessionId).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's review marks")
	);
	await deleteSessionOrigins(device.userId, deviceId, sessionId).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's prompt origins")
	);
	// The copies of the files the session showed (ADR 0150 item 3), with their share links when those exist.
	await deleteScope(device.userId, { kind: "agentSession", deviceId, sessionId }).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's file copies")
	);
	return outcome;
}
