import { setAgentToolsEndpoint } from "#lib/api/v3/agentSettings.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { setAgentTools } from "#lib/server/code/panel/installedAgents.ts";

export const PUT = agentRoute(setAgentToolsEndpoint, async ({ event, deviceId, link, body }) => ({
	items: await setAgentTools({ event, deviceId, link }, body.engine, body.install),
}));

export const fallback = apiMethodNotAllowed;
