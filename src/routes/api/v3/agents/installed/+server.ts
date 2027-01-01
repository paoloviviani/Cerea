import { listInstalledAgentsEndpoint, setDefaultAgentEndpoint } from "#lib/api/v3/agentSettings.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { listInstalledAgents, setDefaultAgent } from "#lib/server/code/panel/installedAgents.ts";

export const GET = agentRoute(listInstalledAgentsEndpoint, async ({ link }) => ({
	items: await listInstalledAgents(link),
}));

export const PUT = agentRoute(setDefaultAgentEndpoint, async ({ event, deviceId, link, body }) => ({
	items: await setDefaultAgent({ event, deviceId, link }, body.engine),
}));

export const fallback = apiMethodNotAllowed;
