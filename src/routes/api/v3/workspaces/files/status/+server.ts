import { getWorkspaceFileStatusEndpoint } from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { toStatus } from "#lib/server/api/v3/serialize/workspaceFiles.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { requireFilesAllowed } from "#lib/server/code/panel/files.ts";

export const GET = agentRoute(getWorkspaceFileStatusEndpoint, async (ctx) => {
	const { workspaceId } = ctx.query;
	await requireFilesAllowed(ctx, workspaceId);
	return toStatus(await callOp(() => ctx.link.filesStatus({ workspaceId })));
});

export const fallback = apiMethodNotAllowed;
