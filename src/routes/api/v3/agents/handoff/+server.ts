import { handOffAgentEndpoint } from "#lib/api/v3/agentSessions.ts";
import { handoffSession } from "#lib/server/code/panel/handoff.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgent } from "#lib/server/api/v3/agentSessions.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const POST = agentRoute(handOffAgentEndpoint, async ({ locals, device, link, body }) => {
	const { computerId: _, agentId, targetComputerId, ...input } = body;
	const { session, deviceId } = await handoffSession(locals, device, link, agentId, {
		...input,
		targetDevice: targetComputerId,
		appSignInId: locals.appSignIn?.id,
	});
	return { computerId: deviceId, agent: toAgent(session) };
});

export const fallback = apiMethodNotAllowed;
