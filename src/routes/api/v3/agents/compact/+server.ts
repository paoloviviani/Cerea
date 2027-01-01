import { compactAgentEndpoint } from "#lib/api/v3/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const POST = agentRoute(compactAgentEndpoint, async ({ link, body }) => {
	await callOp(() =>
		link.sessionCompact({ sessionId: body.agentId, ...(body.force ? { force: true } : {}) })
	);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
