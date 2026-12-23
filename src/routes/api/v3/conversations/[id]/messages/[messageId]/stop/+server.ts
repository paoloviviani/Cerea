import { stopReplyEndpoint } from "#lib/api/v3/send.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedReply } from "#lib/server/api/v3/send.ts";
import { stopReply } from "#lib/server/generation/stopReply.ts";

export const POST = apiRoute(stopReplyEndpoint, async ({ locals, params, body }) => {
	const { conversationId, message } = await ownedReply(locals, params.id, params.messageId);
	await stopReply(conversationId, message, body.lastEvent);
	return {};
});

export const fallback = apiMethodNotAllowed;
