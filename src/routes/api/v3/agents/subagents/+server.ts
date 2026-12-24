import { listAgentSubagentsEndpoint } from "#lib/api/v3/agentTimeline.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { agentSubagents } from "#lib/server/api/v3/agentTimeline.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(listAgentSubagentsEndpoint, async ({ link, query }) => ({
	items: await agentSubagents(link, query.agentId),
}));

export const fallback = apiMethodNotAllowed;
