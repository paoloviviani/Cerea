import { regenerateTitleEndpoint } from "#lib/api/v3/conversations.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { regenerateChatTitle } from "#lib/server/conversation/manage.ts";

export const POST = apiRoute(regenerateTitleEndpoint, async ({ locals, params }) => ({
	title: await regenerateChatTitle(locals, await ownedConversationId(locals, params.id)),
}));

export const fallback = apiMethodNotAllowed;
