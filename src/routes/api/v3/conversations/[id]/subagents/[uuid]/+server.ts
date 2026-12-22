import { getSubAgentEndpoint } from "#lib/api/v3/tasks.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { readSubAgent } from "#lib/server/api/v3/tasks.ts";

export const GET = apiRoute(getSubAgentEndpoint, async ({ locals, params, query }) =>
	readSubAgent(await ownedConversationId(locals, params.id), params.uuid, query)
);

export const fallback = apiMethodNotAllowed;
