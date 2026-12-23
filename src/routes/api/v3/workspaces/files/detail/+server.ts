import { getWorkspaceFileEndpoint } from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { toEntry } from "#lib/server/api/v3/serialize/workspaceFiles.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireFilesAllowed } from "#lib/server/code/panel/files.ts";

export const GET = agentRoute(getWorkspaceFileEndpoint, async (ctx) => {
	const { workspaceId, path } = ctx.query;
	await requireFilesAllowed(ctx, workspaceId);
	const { entry } = await callOp(() => ctx.link.filesStat({ workspaceId, path }));
	return { entry: toEntry(entry) };
});

export const fallback = apiMethodNotAllowed;
