import { ObjectId } from "mongodb";
import { messageEventsEndpoint } from "#lib/api/v3/events.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { streamReply } from "#lib/server/api/v3/serialize/stream.ts";
import { takeStream } from "#lib/server/api/v3/streamLimit.ts";
import { onAppGrantLost, onAppSignInEnded } from "#lib/server/appSignIn/ended.ts";
import { collections } from "#lib/server/database.ts";
import { MAX_LIFETIME_MS } from "#lib/server/generation/turnTail.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { logger } from "#lib/server/logger.ts";
import { sseResponse } from "#lib/server/sse.ts";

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

	const app = locals.appSignIn;
	const release = takeStream(locals.user?._id.toString() ?? locals.sessionId, app?.id);
	if (!release) {
		throw new ApiProblem("rate_limited", "Too many replies are being followed at once.", {
			headers: { "retry-after": "10" },
		});
	}

	return sseResponse(
		event.request.signal,
		async (sse) => {
			sse.onClose(release);
			if (app) {
				sse.onClose(onAppSignInEnded(app.id, sse.close));
				sse.onClose(onAppGrantLost(app.id, sse.close));
			}
			// The stream just closes, and the client reconnects.
			await streamReply(sse, conversationId, message, after).catch((err) =>
				logger.warn({ err }, "api_reply_stream_failed")
			);
		},
		{ lifetimeMs: MAX_LIFETIME_MS }
	);
});

export const fallback = apiMethodNotAllowed;
