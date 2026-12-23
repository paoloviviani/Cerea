import { listAgentEnginesEndpoint } from "#lib/api/v3/agentSessions.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(
	listAgentEnginesEndpoint,
	({ device, deviceId, query: { cursor, limit } }) => ({
		...pageOfArray(
			`agent-engines:${deviceId}`,
			device.backends.map(({ id, version }) => ({ id, version })),
			(engine) => engine.id,
			{ cursor, limit }
		),
		enrollmentExpired: device.credentialState === "expired",
	})
);

export const fallback = apiMethodNotAllowed;
