import { agentImageEndpoint } from "#lib/api/v3/agentTimeline.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { toolImageResponse } from "#lib/server/code/panel/images.ts";

export const GET = agentRoute(agentImageEndpoint, ({ event, link, deviceId, query }) =>
	toolImageResponse(event, link, deviceId, query.agentId, query.sha256)
);

export const fallback = apiMethodNotAllowed;
