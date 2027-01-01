import { setAgentSetupEndpoint } from "#lib/api/v3/agentSettings.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { setAgentSetup } from "#lib/server/code/panel/installedAgents.ts";

export const PUT = agentRoute(setAgentSetupEndpoint, async ({ event, deviceId, link, body }) => ({
	items: await setAgentSetup({ event, deviceId, link }, body.engine, body.setup),
}));

export const fallback = apiMethodNotAllowed;
