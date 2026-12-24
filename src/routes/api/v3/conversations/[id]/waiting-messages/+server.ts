import {
	addWaitingMessageEndpoint,
	listWaitingMessagesEndpoint,
} from "#lib/api/v3/waitingMessages.ts";
import { inUserLocale } from "#lib/server/api/v3/locale.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { addWaiting, listWaiting } from "#lib/server/api/v3/waitingMessages.ts";

export const GET = apiRoute(listWaitingMessagesEndpoint, ({ locals, params }) =>
	listWaiting(locals, params.id)
);

export const POST = apiRoute(addWaitingMessageEndpoint, ({ event, locals, params, body }) => {
	const add = () => addWaiting(locals, event.getClientAddress(), params.id, body);
	// As a send: a message that goes at once runs in the user's language.
	return isWebSession(locals) ? inUserLocale(event, add) : add();
});

export const fallback = apiMethodNotAllowed;
