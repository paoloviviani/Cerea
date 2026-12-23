import { stopAgentEndpoint } from "#lib/api/v3/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const POST = agentRoute(stopAgentEndpoint, async ({ link, body }) => {
	await callOp(() => link.sessionCancel({ sessionId: body.agentId }));
	return undefined;
});

export const fallback = apiMethodNotAllowed;
