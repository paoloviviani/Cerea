import {
	getSessionConnectorsEndpoint,
	setSessionConnectorsEndpoint,
} from "#lib/api/v3/agentSettings.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import {
	connectorOptions,
	getSessionConnectorKeys,
	SessionConnectorsError,
	setSessionConnectorKeys,
} from "#lib/server/code/sessionConnectors.ts";

export const GET = agentRoute(getSessionConnectorsEndpoint, async ({ locals, deviceId, query }) => {
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	const userId = locals.user._id;
	const [options, selected] = await Promise.all([
		connectorOptions(userId, deviceId),
		query.agentId ? getSessionConnectorKeys(userId, deviceId, query.agentId) : [],
	]);
	return { options, selected };
});

export const PUT = agentRoute(setSessionConnectorsEndpoint, async ({ locals, deviceId, body }) => {
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	try {
		return {
			selected: await setSessionConnectorKeys(locals.user._id, deviceId, body.agentId, body.keys),
		};
	} catch (err) {
		if (err instanceof SessionConnectorsError) {
			throw new ApiProblem("invalid_request", err.message);
		}
		throw err;
	}
});

export const fallback = apiMethodNotAllowed;
