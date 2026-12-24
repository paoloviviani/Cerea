import {
	answerAgentApprovalEndpoint,
	listAgentApprovalsEndpoint,
} from "#lib/api/v3/agentApprovals.ts";
import {
	answerAsk,
	askKey,
	permissionItem,
	questionItem,
	shownAsks,
} from "#lib/server/api/v3/agentApprovals.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { pageById } from "#lib/server/api/v3/arrayPage.ts";
import { inUserLocale } from "#lib/server/api/v3/locale.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";

export const GET = agentRoute(
	listAgentApprovalsEndpoint,
	async ({ event, deviceId, link, query }) => {
		const pending = await shownAsks(link, deviceId);
		// The web draws its own cards, from the ask as the computer sends it.
		const web = isWebSession(event.locals);
		const items = await inUserLocale(event, () => [
			...pending.permissions.map((row) => ({
				...permissionItem(row, deviceId),
				...(web ? { web: { request: row.request } } : {}),
			})),
			...pending.questions.map((row) => ({
				...questionItem(row, deviceId),
				...(web ? { web: { request: row.request } } : {}),
			})),
		]);
		const page = pageById("agent-approvals", items, askKey, query);
		return { ...page, complete: pending.complete !== false };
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
