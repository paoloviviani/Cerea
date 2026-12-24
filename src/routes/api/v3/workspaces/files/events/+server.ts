import { watchWorkspaceFilesEndpoint } from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { fileEventStream } from "#lib/server/api/v3/workspaceFiles.ts";

export const GET = agentRoute(watchWorkspaceFilesEndpoint, (ctx) =>
	fileEventStream(ctx.event, ctx, ctx.query.workspaceId, ctx.query.path)
);

export const fallback = apiMethodNotAllowed;
