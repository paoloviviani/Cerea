import { stopReplyEndpoint } from "#lib/api/v3/send.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { stopSentReply } from "#lib/server/api/v3/send.ts";

export const POST = apiRoute(stopReplyEndpoint, async ({ locals, params, body }) => {
	await stopSentReply(locals, params.id, params.messageId, body.lastEvent);
	return {};
});

export const fallback = apiMethodNotAllowed;
