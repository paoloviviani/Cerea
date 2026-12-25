import { withdrawWaitingMessageEndpoint } from "#lib/api/v3/waitingMessages.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { withdrawWaiting } from "#lib/server/api/v3/waitingMessages.ts";

export const DELETE = apiRoute(withdrawWaitingMessageEndpoint, ({ locals, params, query }) =>
	withdrawWaiting(locals, params.id, params.messageId, query.take)
);

export const fallback = apiMethodNotAllowed;
