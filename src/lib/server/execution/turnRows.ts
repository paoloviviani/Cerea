import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { previewOwner, releasePreviewOwnerStrings } from "#lib/server/office/previewStore.ts";
import type { CodeExecutionOutput } from "#lib/types/CodeExecutionOutput.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import { followsOneVersionPerTurn } from "#lib/utils/turnVersions.ts";

/**
 * The server side of "at most one version per assistant turn" for stored files (ADR 0135
 * decision 3, `utils/turnVersions.ts`). A stored file version is a `codeExecutionOutputs`
 * row; the row a turn made for a name carries `turnMessageId`, and a further write of the
 * same turn to that name updates the row instead of adding one (`storeDeliverable`). The
 * helpers here are what that needs: knowing that a message follows the rule, serialising the
 * writes of one turn to one name, and retiring the bytes a version no longer has.
 */

/**
 * The turn id to use for a write by this assistant message, or undefined when it does not
 * follow the rule (a message of an older conversation, or none that is stored): then every
 * write is a version of its own, as before.
 */
export async function turnIdFor(
	conversationId: Conversation["_id"],
	messageId: string | undefined
): Promise<string | undefined> {
	if (!messageId) return undefined;
	try {
		const conversation = await collections.conversations.findOne(
			{ _id: conversationId },
			{ projection: { messages: { $elemMatch: { id: messageId, from: "assistant" } } } }
		);
		return followsOneVersionPerTurn(conversation?.messages?.[0]) ? messageId : undefined;
	} catch {
		return undefined;
	}
}

const chains = new Map<string, Promise<unknown>>();

/**
 * Runs `work` after every earlier call with the same key has finished: two tool calls of one
 * turn writing the same file in parallel are applied one after the other, in the order they
 * arrived, so the last write wins and none is lost. (One process runs a turn; a second process
 * racing the same turn is caught by the store's unique indexes.)
 */
export async function withTurnLock<T>(key: string, work: () => Promise<T>): Promise<T> {
	const previous = chains.get(key) ?? Promise.resolve();
	const run = previous.then(work, work);
	const tail = run.catch(() => undefined);
	chains.set(key, tail);
	try {
		return await run;
	} finally {
		if (chains.get(key) === tail) chains.delete(key);
	}
}

export function turnLockKey(conversationId: ObjectId, name: string, turnId: string): string {
	return `${conversationId.toString()}\u0000${name}\u0000${turnId}`;
}

/**
 * One write of a PDF name at a time: the user's saves in the PDF viewer and the assistant's
 * writes (`storeDeliverable`). Other names run at once, as they always did.
 */
export function withPdfNameLock<T>(
	conversationId: ObjectId,
	name: string,
	work: () => Promise<T>
): Promise<T> {
	return /\.pdf$/i.test(name)
		? withTurnLock(`${conversationId.toString()}\u0000${name}`, work)
		: work();
}

/**
 * A share link made to the turn's version keeps pointing at that version, whatever bytes the
 * version has when the turn ends: its snapshot follows the row.
 */
export async function repointShares(
	conversationId: ObjectId,
	name: string,
	from: string,
	to: { sha256: string; size: number; mime: string; version?: number }
): Promise<void> {
	await collections.sharedArtifacts
		.updateMany(
			{
				conversationId,
				"snapshot.kind": "file",
				"snapshot.name": name,
				"snapshot.sha256": from,
			},
			{
				$set: {
					"snapshot.sha256": to.sha256,
					"snapshot.size": to.size,
					"snapshot.mime": to.mime,
					...(to.version ? { "snapshot.version": to.version } : {}),
					updatedAt: new Date(),
				},
			}
		)
		.catch((err) => logger.error({ err }, "[turn-versions] failed to follow a share link"));
}

/**
 * Free the bytes of a version that no row has any more: the blob, unless another row still
 * names it, and the Office preview made from it. A failure leaves the blob for the orphan
 * sweep (`sweepOrphanedDeliverableBytes`), which deletes bytes no row names.
 */
export async function freeBytes(
	row: Pick<CodeExecutionOutput, "_id" | "gridFsId" | "sha256" | "conversationId">
): Promise<void> {
	const stillNamed = await collections.codeExecutionOutputs.findOne(
		{ gridFsId: row.gridFsId, _id: { $ne: row._id } },
		{ projection: { _id: 1 } }
	);
	if (!stillNamed) {
		await collections.blobStore
			.delete("codeOutputs", row.gridFsId)
			.catch((err) =>
				logger.error({ err, id: row.gridFsId.toString() }, "[turn-versions] failed to free bytes")
			);
	}
	await releasePreviewOwnerStrings([
		previewOwner("out", row.conversationId.toString(), row.sha256),
	]).catch((err) => logger.error({ err }, "[turn-versions] failed to release office previews"));
}

/** The shas a version stood for earlier in its turn, without the current one. */
export function earlierShasOf(
	row: Pick<CodeExecutionOutput, "sha256" | "earlierShas">,
	now: string
): string[] {
	return [...new Set([...(row.earlierShas ?? []), row.sha256])].filter((sha) => sha !== now);
}
