import { getAgentEndpoint } from "#lib/api/v3/agentSessions.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { resolveWorkspace } from "#lib/server/code/panel/lookup.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { toAgent } from "#lib/server/api/v3/agentSessions.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(getAgentEndpoint, async ({ device, link, query }) => {
	const { session } = await callOp(() => link.sessionGet({ sessionId: query.agentId }));
	const workspace = await resolveWorkspace(link, session.workspaceId).catch(() => null);
	return {
		agent: toAgent(session),
		...(workspace ? { cwd: workspace.path } : {}),
		enrollmentExpired: device.credentialState === "expired",
	};
});

export const fallback = apiMethodNotAllowed;
