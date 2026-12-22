import { getTaskEndpoint } from "#lib/api/v3/tasks.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId, signedIn } from "#lib/server/api/v3/owned.ts";
import { readTask } from "#lib/server/api/v3/tasks.ts";

export const GET = apiRoute(getTaskEndpoint, async ({ locals, params, query }) => {
	const user = signedIn(locals);
	return readTask(user._id, await ownedConversationId(locals, params.id), params.taskId, query);
});

export const fallback = apiMethodNotAllowed;
