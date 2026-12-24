/**
 * A stop of one reply (`/api/v3`), beside the web's stop of a whole conversation
 * (`abortedGenerations`). It is written on the reply's running generation, which its run polls,
 * whichever process it is in. A new run of the same message has a new generation, so an old stop
 * never reaches it.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import type { Generation } from "#lib/types/Generation.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

/** The key a run is registered under in `AbortRegistry`, for a stop in its own process. */
export const replyKey = (conversationId: ObjectId, messageId: string): string =>
	`${conversationId.toString()}/${messageId}`;

export async function readReplyStop(
	conversationId: ObjectId,
	messageId: string,
	generationId: string
): Promise<NonNullable<Generation["stop"]> | null> {
	const row = await collections.generations.findOne(
		{ generationId, conversationId, messageId },
		{ projection: { stop: 1 } }
	);
	return row?.stop ?? null;
}

/**
 * After a run has honoured a stop: takes away the web's stop marker, which would otherwise stop
 * the next message too. A run stopped by its own reply's stop leaves the marker while another run
 * of the chat is going, for whom it may be.
 */
export async function consumeStopMarker(
	conversationId: ObjectId,
	messageId: string,
	generationId: string
): Promise<void> {
	if (
		(await readReplyStop(conversationId, messageId, generationId)) &&
		(await collections.generations.countDocuments(
			{ conversationId, status: "running", generationId: { $ne: generationId } },
			{ limit: 1 }
		))
	) {
		return;
	}
	await collections.abortedGenerations.deleteOne({ conversationId });
}

/** The text cut to what the user had seen, never into what an earlier run of the message wrote. */
export function clampToReplyStop(
	content: string,
	initialLength: number,
	stop: Generation["stop"] | null
): string {
	if (stop?.contentLength === undefined) return content;
	const to = Math.max(initialLength, Math.min(content.length, stop.contentLength));
	return safeSlice(content, 0, to);
}
