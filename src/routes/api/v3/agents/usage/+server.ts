import { getAgentUsageEndpoint } from "#lib/api/v3/agentSessions.ts";
import { sessionGatewayUsage } from "#lib/server/code/sessionUsage.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";

export const GET = agentRoute(getAgentUsageEndpoint, async ({ locals, query }) => {
	const { agentId, sinceAgoMs, untilAgoMs } = query;
	if (!locals.token) return { available: false };
	const now = Date.now();
	const ago = (ms: number | undefined) => (ms === undefined ? undefined : new Date(now - ms));
	const since = ago(sinceAgoMs);
	const usage = await sessionGatewayUsage(
		locals.token,
		agentId,
		since ? { since, until: ago(untilAgoMs) } : undefined
	);
	if (!usage) return { available: false };
	return {
		available: true,
		...(usage.currency ? { currency: usage.currency } : {}),
		...(usage.session ? { session: usage.session } : {}),
		...(usage.window ? { window: usage.window } : {}),
	};
});

export const fallback = apiMethodNotAllowed;
