import { messageCostEndpoint } from "#lib/api/v3/conversations.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { resolveConversation } from "#lib/server/api/utils/resolveConversation.ts";
import { messageCost } from "#lib/server/conversation/manage.ts";

export const GET = apiRoute(messageCostEndpoint, async ({ locals, params }) => {
	const id = await ownedConversationId(locals, params.id);
	const cost = await messageCost(
		locals,
		await resolveConversation(id.toString(), locals),
		params.messageId
	);
	return {
		available: cost.available,
		cost: cost.cost ?? null,
		currency: cost.currency ?? null,
	};
});

export const fallback = apiMethodNotAllowed;
