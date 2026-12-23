import { revertAgentEndpoint } from "#lib/api/v3/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const POST = agentRoute(revertAgentEndpoint, async ({ link, body }) => {
	const { agentId: sessionId, messageId } = body;
	if (messageId === null) {
		await callOp(() => link.sessionUnrevert({ sessionId }));
	} else {
		await callOp(() => link.sessionRevert({ sessionId, messageId }));
	}
	return undefined;
});

export const fallback = apiMethodNotAllowed;
