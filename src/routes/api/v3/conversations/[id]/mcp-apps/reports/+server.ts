import { reportMcpAppErrorsEndpoint } from "#lib/api/v3/artifacts.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { reportPageErrors } from "#lib/server/mcp/apps/cardRoutes.ts";
import { requireSameOriginJson } from "#lib/server/mcp/apps/sameOrigin.ts";

export const POST = apiRoute(
	reportMcpAppErrorsEndpoint,
	async ({ event, locals, params, body }) => {
		if (isWebSession(locals)) requireSameOriginJson(event.request, event.url);
		const conversationId = await ownedConversationId(locals, params.id);
		const who = locals.user?._id?.toString() ?? locals.sessionId ?? "";
		if (!(await reportPageErrors(conversationId, who, body))) {
			throw new ApiProblem("not_found", "No such page in this conversation.");
		}
		return undefined;
	}
);

export const fallback = apiMethodNotAllowed;
