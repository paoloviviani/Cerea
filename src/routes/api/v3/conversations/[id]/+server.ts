import {
	deleteConversationEndpoint,
	getConversationEndpoint,
	updateConversationEndpoint,
} from "#lib/api/v3/conversations.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { changeConversation, openConversation } from "#lib/server/api/v3/conversations.ts";
import { noConversation, objectIdFrom } from "#lib/server/api/v3/owned.ts";
import { deleteConversation } from "#lib/server/conversation/manage.ts";

export const GET = apiRoute(getConversationEndpoint, ({ locals, params, query }) =>
	openConversation(locals, params.id, query.markRead)
);

export const PATCH = apiRoute(updateConversationEndpoint, ({ locals, params, body }) =>
	changeConversation(locals, params.id, body)
);

export const DELETE = apiRoute(deleteConversationEndpoint, async ({ locals, params }) => {
	const id = objectIdFrom(params.id);
	if (!id || !(await deleteConversation(locals, id))) throw noConversation();
	return undefined;
});

export const fallback = apiMethodNotAllowed;
