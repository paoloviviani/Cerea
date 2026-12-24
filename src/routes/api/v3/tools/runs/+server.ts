import { listToolRunsEndpoint } from "#lib/api/v3/tools.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { runItem, toolRunPage } from "#lib/server/api/v3/tools.ts";

export const GET = apiRoute(listToolRunsEndpoint, async ({ locals, query }) => {
	const { runs, nextCursor } = await toolRunPage(signedIn(locals)._id, query.tool, query);
	return { items: runs.map(runItem), nextCursor };
});

export const fallback = apiMethodNotAllowed;
