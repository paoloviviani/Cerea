import { listBrowserComputersEndpoint } from "#lib/api/v3/browser.ts";
import { pageOfArray } from "#lib/server/api/v3/arrayPage.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { readyComputers, requireBrowserUse } from "#lib/server/browser/gate.ts";
import { ownsConversation } from "#lib/server/browser/openRequest.ts";

export const GET = apiRoute(listBrowserComputersEndpoint, async ({ locals, query }) => {
	const { userId } = requireBrowserUse(locals);
	const { conversationId } = query;
	if (conversationId !== undefined && !(await ownsConversation(locals, conversationId))) {
		throw new ApiProblem("not_found", "Conversation not found.");
	}
	// `headless` stays in the published contract, always false: no computer's browser is windowless now.
	const computers = (await readyComputers(locals, userId, conversationId)).map((c) => ({
		...c,
		headless: false,
	}));
	return pageOfArray("browser-computers", computers, (c) => c.id, query);
});

export const fallback = apiMethodNotAllowed;
