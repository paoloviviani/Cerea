import { listWorkspaceFilesEndpoint } from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { toFolder } from "#lib/server/api/v3/serialize/workspaceFiles.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireFilesAllowed } from "#lib/server/code/panel/files.ts";

export const GET = agentRoute(listWorkspaceFilesEndpoint, async (ctx) => {
	const { workspaceId, path = ".", ignored } = ctx.query;
	await requireFilesAllowed(ctx, workspaceId);
	return toFolder(
		await callOp(() => ctx.link.filesList({ workspaceId, path, ignored: ignored !== "false" }))
	);
});

export const fallback = apiMethodNotAllowed;
