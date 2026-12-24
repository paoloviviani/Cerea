/**
 * Deleting a coding-agent session, for good: the computer's copy (the transcript; files stay) and
 * what Cerea keeps for it. The one body behind the panel's delete and archive routes and the
 * chat's `agent_delete`.
 */
import { agentFeedForget } from "#lib/server/code/agentFeed.ts";
import { dropSessionWakes } from "#lib/server/code/chatWake.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { logger } from "#lib/server/logger.ts";
import { deleteSessionChats } from "#lib/server/code/panel/sessionChats.ts";
import { deleteSessionOrigins } from "#lib/server/code/messageOrigins.ts";
import { deleteSessionReviewMarks } from "#lib/server/code/reviewMarks.ts";
import { deleteSessionConnectors } from "#lib/server/code/sessionConnectors.ts";
import {
	isListingIncomplete,
	isSessionAlreadyGone,
	isUntracked,
	lookUpSession,
} from "#lib/server/code/sessionRemoval.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";
import { deleteAttachments } from "#lib/server/files/attachmentStore.ts";
import { revokeRunTokens } from "#lib/server/runTools/runToken.ts";
import { deleteScope } from "#lib/server/transfer/fileRegistry.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import { OpError } from "#lib/types/machineProtocol.ts";

const SESSION_NOT_KNOWN =
	"It is not known whether the session is still on the computer, so it was not deleted. Try again later.";

export const DELETE_NOT_CONFIRMED =
	"The computer could not confirm that the session was deleted, so it may come back. Updating galopin on that computer fixes this.";

type DeleteDevice = Pick<CodeDevice, "_id" | "userId" | "backends">;

/** The delete was sent, but the computer's answer does not say the session is gone. */
export const isDeleteUnconfirmed = (err: unknown): boolean =>
	err instanceof OpError && err.details?.notConfirmed === true;

/**
 * One delete. A galopin that knows says `confirmed`. An older one answers `{}`: on opencode it had
 * passed every failure on, so that is an answer; on the other engines it answered `{}` whatever
 * happened.
 */
async function sendDelete(
	link: MachineLink,
	device: DeleteDevice,
	sessionId: string,
	wait: <T>(call: Promise<T>) => Promise<T>
): Promise<void> {
	const answer = await wait(link.sessionDelete({ sessionId }));
	const backends = device.backends ?? [];
	const onlyOpencode = backends.length > 0 && backends.every((b) => b.id === "opencode");
	if (answer.confirmed !== true && !onlyOpencode) {
		throw new OpError("backend", DELETE_NOT_CONFIRMED, { notConfirmed: true });
	}
}

/** galopin did not track the id: gone only if a fresh listing agrees, else deleted now. */
async function deleteUntracked(
	link: MachineLink,
	device: DeleteDevice,
	sessionId: string,
	wait: <T>(call: Promise<T>) => Promise<T>
): Promise<"deleted" | "gone"> {
	const found = await lookUpSession(link, sessionId, wait);
	if (found.state === "gone") return "gone";
	if (found.state !== "there") throw new OpError("backend", SESSION_NOT_KNOWN);
	try {
		await sendDelete(link, device, sessionId, wait);
	} catch (err) {
		if (!isSessionAlreadyGone(err) || isUntracked(err)) throw err;
		return "gone";
	}
	return "deleted";
}

/**
 * Returns once the computer has confirmed: "deleted", or "gone" when it was not there any more.
 * Throws otherwise (the computer's refusal, no answer, or an answer that confirms nothing:
 * `isDeleteUnconfirmed`), and then nothing Cerea keeps is touched. `wait` bounds each call to the
 * computer.
 */
export async function deleteCodeSession(
	link: MachineLink,
	device: DeleteDevice,
	sessionId: string,
	wait: <T>(call: Promise<T>) => Promise<T> = (call) => call
): Promise<"deleted" | "gone"> {
	let outcome: "deleted" | "gone" = "deleted";
	try {
		await sendDelete(link, device, sessionId, wait);
	} catch (err) {
		if (!isSessionAlreadyGone(err)) throw err;
		outcome = isUntracked(err) ? await deleteUntracked(link, device, sessionId, wait) : "gone";
	}
	const deviceId = device._id.toHexString();
	agentFeedForget(deviceId, sessionId);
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
	// goose gives a deleted session's id out again: the next one must inherit neither its chat nor
	// its connectors.
	await deleteSessionChats(device.userId, deviceId, sessionId).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's chat link")
	);
	await deleteSessionConnectors(device.userId, deviceId, sessionId).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's connector choice")
	);
	await dropSessionWakes(device.userId, deviceId, sessionId).catch((err) =>
		logger.error({ err, sessionId }, "failed to drop a deleted session's waiting wake")
	);
	// The copies of the files the session showed (ADR 0150 item 3), with their share links when those exist.
	await deleteScope(device.userId, { kind: "agentSession", deviceId, sessionId }).catch((err) =>
		logger.error({ err, sessionId }, "failed to delete a deleted session's file copies")
	);
	return outcome;
}

/** `deleteCodeSession` for the panel: a lost answer is said in the user's words. */
export async function deleteCodeSessionForPanel(
	link: MachineLink,
	device: DeleteDevice,
	sessionId: string
): Promise<"deleted" | "gone"> {
	try {
		return await deleteCodeSession(link, device, sessionId);
	} catch (err) {
		// Nothing was sent to the engine: say the session was not deleted.
		if (isListingIncomplete(err)) throw new OpError("backend", SESSION_NOT_KNOWN);
		if (err instanceof OpError && err.details?.linkLost === true) {
			throw new OpError(
				"unavailable",
				"The computer did not answer, so it is not known whether the session was deleted. Try again later.",
				err.details
			);
		}
		throw err;
	}
}
