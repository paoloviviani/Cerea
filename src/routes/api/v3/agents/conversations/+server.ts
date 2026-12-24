import { listAgentConversationsEndpoint } from "#lib/api/v3/agentSessions.ts";
import { requireAgents } from "#lib/server/api/v3/agentRoute.ts";
import { listAgentConversations } from "#lib/server/api/v3/agentSessions.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

export const GET = apiRoute(
	listAgentConversationsEndpoint,
	({ locals, query }) => listAgentConversations(locals, query),
	{ before: requireAgents }
);

export const fallback = apiMethodNotAllowed;
