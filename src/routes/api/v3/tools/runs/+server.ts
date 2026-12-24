import { z } from "zod";
import { listToolRunsEndpoint } from "#lib/api/v3/tools.ts";
import { decodeCursor, encodeCursor } from "#lib/server/api/v3/cursor.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { runItem } from "#lib/server/api/v3/tools.ts";
import { listToolRuns } from "#lib/server/tools/runs.ts";

const position = z.object({ before: z.string().regex(/^[0-9a-f]{24}$/) });

export const GET = apiRoute(listToolRunsEndpoint, async ({ locals, query }) => {
	const user = signedIn(locals);
	const list = `tool-runs:${query.tool}`;
	const before = query.cursor ? decodeCursor(list, position, query.cursor).before : undefined;
	const { runs, hasMore } = await listToolRuns(user._id, query.tool, {
		before,
		limit: query.limit,
	});
	const last = runs.at(-1);
	return {
		items: runs.map(runItem),
		nextCursor: hasMore && last ? encodeCursor(list, position, { before: last.id }) : null,
	};
});

export const fallback = apiMethodNotAllowed;
