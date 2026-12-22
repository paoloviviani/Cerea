import { deleteMessageEndpoint } from "#lib/api/v3/conversations.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { resolveConversation } from "#lib/server/api/utils/resolveConversation.ts";
import { deleteChatMessage } from "#lib/server/conversation/manage.ts";

export const DELETE = apiRoute(deleteMessageEndpoint, async ({ locals, params }) => {
	const id = await ownedConversationId(locals, params.id);
	await deleteChatMessage(await resolveConversation(id.toString(), locals), params.messageId);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
