import { ObjectId } from "mongodb";
import { messageEventsEndpoint } from "#lib/api/v3/replyEvents.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { streamReply } from "#lib/server/api/v3/serialize/stream.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { onAccessEnded, takeStreamSlot } from "#lib/server/api/v3/streams.ts";
import { collections } from "#lib/server/database.ts";
import { MAX_LIFETIME_MS } from "#lib/server/generation/turnTail.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { logger } from "#lib/server/logger.ts";
import { sseResponse } from "#lib/server/sse.ts";

/** Sent after this long without a byte, so that with the check's step one comes within 2 s. */
const HEARTBEAT = { afterMs: 1_750, checkEveryMs: 250 };

export const GET = apiRoute(messageEventsEndpoint, async ({ event, locals, params, query }) => {
	const notFound = () => new ApiProblem("not_found", "There is no such reply.");
	if (!ObjectId.isValid(params.id)) throw notFound();
	const conversationId = new ObjectId(params.id);
	const found = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { messages: { $elemMatch: { id: params.messageId } } } }
	);
	const message = found?.messages?.[0];
	if (message?.from !== "assistant") throw notFound();

	// Sent again by EventSource when it reconnects, so it wins over the address.
	const lastId = event.request.headers.get("last-event-id");
	const fromHeader = lastId && /^\d{1,15}$/.test(lastId) ? Number(lastId) : undefined;
	const after = fromHeader ?? query.after ?? 0;

	const release = takeStreamSlot(locals);

	return sseResponse(
		event.request.signal,
		async (sse) => {
			sse.onClose(release);
			sse.onClose(onAccessEnded(locals, sse.close));
			// The stream just closes, and the client reconnects.
			const web = isWebSession(locals);
			await streamReply(sse, conversationId, message, after, { web }).catch((err) =>
				logger.warn({ err }, "api_reply_stream_failed")
			);
		},
		// By the time since the last byte: what is logged may publish nothing for long.
		{ lifetimeMs: MAX_LIFETIME_MS, wellFormed: true, idleHeartbeat: HEARTBEAT }
	);
});

export const fallback = apiMethodNotAllowed;
