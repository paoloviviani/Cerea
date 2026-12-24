/** Stopping one reply (`/api/v3`): wherever it runs, whether it has begun, is running or is parked. */
import type { ObjectId } from "mongodb";
import { AbortRegistry } from "#lib/server/abortRegistry.ts";
import { collections } from "#lib/server/database.ts";
import { isUnfinished, replyStatus } from "#lib/server/api/v3/serialize/status.ts";
import { endRoundOnStop } from "#lib/server/generation/parkedSweeper.ts";
import { replyKey } from "#lib/server/generation/replyStop.ts";
import { holdWaitingMessages } from "#lib/server/generation/waitingMessages.ts";
import { logger } from "#lib/server/logger.ts";
import type { Generation } from "#lib/types/Generation.ts";
import type { Message } from "#lib/types/Message.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";

/** How much of the message's content a reader that had event `lastEvent` had seen of `run`. */
async function seenLength(run: Generation, lastEvent: number): Promise<number> {
	const events = await collections.generationEvents
		.find(
			{
				conversationId: run.conversationId,
				messageId: run.messageId,
				generationId: run.generationId,
				seq: { $lte: lastEvent },
				"event.type": MessageUpdateType.Stream,
			},
			{ projection: { event: 1 } }
		)
		.toArray();
	return events.reduce(
		(length, { event }) =>
			length + (event.type === MessageUpdateType.Stream ? event.token.length : 0),
		run.initialContentLength ?? 0
	);
}

/** A reply that has ended is left as it is, so a stop is safe to repeat. */
export async function stopReply(
	conversationId: ObjectId,
	message: Message,
	lastEvent?: number
): Promise<void> {
	// First, so that the end of the run cannot send what waits for it, and also when it has just
	// ended: the user who pressed Stop does not want it sent.
	await holdWaitingMessages(conversationId, message.id);
	if (!isUnfinished(await replyStatus(conversationId, message))) return;
	const runs = await collections.generations
		.find({ conversationId, messageId: message.id, status: "running" })
		.toArray();
	for (const run of runs) {
		const contentLength = lastEvent === undefined ? undefined : await seenLength(run, lastEvent);
		// The first stop says where the text ends.
		await collections.generations.updateOne(
			{ _id: run._id, status: "running", stop: { $exists: false } },
			{
				$set: {
					stop: { at: new Date(), ...(contentLength === undefined ? {} : { contentLength }) },
				},
			}
		);
	}
	// After the row is written: a run in this process stops at once, one elsewhere when it looks.
	AbortRegistry.getInstance().abort(replyKey(conversationId, message.id));
	// What is parked for this reply must not bring it back, and its questions are over.
	await endRoundOnStop(conversationId, message.id);
	const now = new Date();
	await collections.mcpElicitations
		.updateMany(
			{ conversationId, status: "pending", "pending.messageId": message.id },
			{
				$set: {
					status: "resolved",
					action: "cancel",
					resolvedAt: now,
					consumedAt: now,
					updatedAt: now,
					stopped: true,
				},
			}
		)
		.catch((err) => logger.error({ err }, "[stop] failed to close a stopped reply's questions"));
}
