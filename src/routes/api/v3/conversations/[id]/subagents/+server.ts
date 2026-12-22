import { listSubAgentsEndpoint } from "#lib/api/v3/tasks.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { listSubAgents } from "#lib/server/api/v3/tasks.ts";

export const GET = apiRoute(listSubAgentsEndpoint, async ({ locals, params, query }) =>
	listSubAgents(await ownedConversationId(locals, params.id), query)
);

export const fallback = apiMethodNotAllowed;
