import { getAgentRulesEndpoint, removeAgentRuleEndpoint } from "#lib/api/v3/agentApprovals.ts";
import { toRules } from "#lib/server/api/v3/agentApprovals.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { forgetApproval, sessionRules } from "#lib/server/code/panel/approvals.ts";

export const GET = agentRoute(getAgentRulesEndpoint, async ({ link, query }) =>
	toRules(await sessionRules(link, query.agentId))
);

export const DELETE = agentRoute(
	removeAgentRuleEndpoint,
	async ({ event, deviceId, link, query }) => {
		await forgetApproval({ event, deviceId, link }, query.agentId, query.ruleId);
		return undefined;
	}
);

export const fallback = apiMethodNotAllowed;
