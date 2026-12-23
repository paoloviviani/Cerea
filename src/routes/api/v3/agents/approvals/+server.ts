import {
	answerAgentApprovalEndpoint,
	listAgentApprovalsEndpoint,
} from "#lib/api/v3/agentApprovals.ts";
import {
	answerAsk,
	askKey,
	permissionItem,
	questionItem,
} from "#lib/server/api/v3/agentApprovals.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { pageById } from "#lib/server/api/v3/arrayPage.ts";
import { inUserLocale } from "#lib/server/api/v3/locale.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { pendingAsks } from "#lib/server/code/panel/approvals.ts";

export const GET = agentRoute(
	listAgentApprovalsEndpoint,
	async ({ event, deviceId, link, query }) => {
		const pending = await pendingAsks(link, deviceId);
		const items = await inUserLocale(event, () => [
			...pending.permissions.map((row) => permissionItem(row, deviceId)),
			...pending.questions.map((row) => questionItem(row, deviceId)),
		]);
		return pageById("agent-approvals", items, askKey, query);
	}
);

export const POST = agentRoute(
	answerAgentApprovalEndpoint,
	async ({ event, deviceId, link, body }) => {
		await answerAsk({ event, deviceId, link }, body);
		return undefined;
	}
);

export const fallback = apiMethodNotAllowed;
