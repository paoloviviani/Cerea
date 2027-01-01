import { listAgentEnginesEndpoint } from "#lib/api/v3/agentSessions.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(listAgentEnginesEndpoint, ({ device }) => ({
	items: device.backends.map(({ id, version, engine }, index) => ({
		id,
		version,
		...(engine ? { engine } : {}),
		default: index === 0,
	})),
	enrollmentExpired: device.credentialState === "expired",
}));

export const fallback = apiMethodNotAllowed;
