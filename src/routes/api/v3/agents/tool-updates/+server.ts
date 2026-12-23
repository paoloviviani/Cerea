import { agentToolUpdatesEndpoint } from "#lib/api/v3/agentTimeline.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { agentToolUpdates } from "#lib/server/api/v3/agentTimeline.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";

export const GET = agentRoute(
	agentToolUpdatesEndpoint,
	async ({ event, locals, device, deviceId, link, query }) => ({
		updates: await agentToolUpdates({
			...query,
			device,
			deviceId,
			link,
			web: isWebSession(locals),
			signal: event.request.signal,
		}),
	})
);

export const fallback = apiMethodNotAllowed;
