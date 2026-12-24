import { retryPastChatsEndpoint } from "#lib/api/v3/projectContent.ts";
import { pastChatsItem, projectCall } from "#lib/server/api/v3/projects.ts";
import { retryPastChats } from "#lib/server/knowledge/pastChats.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireProjectAccess } from "#lib/server/projects.ts";

export const POST = apiRoute(retryPastChatsEndpoint, async ({ locals, params }) => {
	const access = await requireProjectAccess(locals, params.id);
	const index = await projectCall(() => retryPastChats(access, locals), locals);
	return pastChatsItem(locals, index, true);
});

export const fallback = apiMethodNotAllowed;
