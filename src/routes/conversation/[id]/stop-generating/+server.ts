import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { ABORT_CHANNEL, AbortedGenerations } from "#lib/server/abortedGenerations.ts";
import { getBus } from "#lib/server/bus/index.ts";
import { collections } from "#lib/server/database.ts";
import { AbortRegistry } from "#lib/server/abortRegistry.ts";
import { endRoundOnStop } from "#lib/server/generation/parkedSweeper.ts";
import { holdWaitingMessages } from "#lib/server/generation/waitingMessages.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";

const stopPointSchema = z.object({
	generationId: z.string().uuid(),
	seenContentLength: z.number().int().nonnegative(),
});

/**
 * Ideally, we'd be able to detect the client-side abort, see https://github.com/huggingface/chat-ui/pull/88#issuecomment-1523173850
 */
export async function POST({ params, locals, request }) {
	if (!locals.user && !locals.sessionId) {
		error(401, "Unauthorized");
	}

	const conversationId = new ObjectId(params.id);

	const conversation = await collections.conversations.findOne({
		_id: conversationId,
		...ownerCondition(locals),
	});

	if (!conversation) {
		error(404, "Conversation not found");
	}

	// Optional stop point from the stopping client (see AbortedGeneration).
	// Parsed leniently: a stop must succeed even with a missing or malformed
	// body (legacy clients send none).
	let stopPoint: z.infer<typeof stopPointSchema> | undefined;
	try {
		stopPoint = stopPointSchema.parse(await request.json());
	} catch {
		stopPoint = undefined;
	}

	// Held first, so that the end of a stopped run cannot send what waits for it.
	await holdWaitingMessages(conversationId);

	// Write the marker before aborting the in-process registry so a finalize
	// triggered by a same-pod abort always finds the stop point on it.
	const stoppedAt = new Date();
	await collections.abortedGenerations.updateOne(
		{ conversationId },
		{
			$set: { updatedAt: stoppedAt, ...stopPoint },
			$setOnInsert: { createdAt: stoppedAt },
		},
		{ upsert: true }
	);
	// This process's own generation sees the stop on its next check; other processes read the row.
	AbortedGenerations.getInstance().noteAbort(conversationId.toString(), stoppedAt);
	// Ring the other processes, after the row is written: they look at once instead of on their next poll.
	getBus().publish(ABORT_CHANNEL);

	AbortRegistry.getInstance().abort(conversationId.toString());

	// Stop ends the turn's round: a code run, wait or approval parked for it must not
	// resume the turn after the user stopped it (C155).
	await endRoundOnStop(conversationId).catch(() => 0);

	return new Response();
}
