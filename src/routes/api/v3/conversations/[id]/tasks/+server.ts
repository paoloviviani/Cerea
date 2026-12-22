import { listTasksEndpoint } from "#lib/api/v3/tasks.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId, signedIn } from "#lib/server/api/v3/owned.ts";
import { slicePage } from "#lib/server/api/v3/tasks.ts";
import { listTasks, toView } from "#lib/server/backgroundTasks/store.ts";

export const GET = apiRoute(listTasksEndpoint, async ({ locals, params, query }) => {
	const user = signedIn(locals);
	const id = await ownedConversationId(locals, params.id);
	const page = slicePage("tasks", await listTasks(user._id, id), query);
	return { ...page, items: page.items.map(toView) };
});

export const fallback = apiMethodNotAllowed;
