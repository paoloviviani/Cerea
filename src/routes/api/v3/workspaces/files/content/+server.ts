import {
	deleteWorkspaceFileEndpoint,
	getWorkspaceFileContentEndpoint,
	saveWorkspaceFileContentEndpoint,
} from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { toContent, toEntry } from "#lib/server/api/v3/serialize/workspaceFiles.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import {
	deleteFile,
	readFile,
	requireDeleteAllowed,
	requireFilesAllowed,
	saveFile,
} from "#lib/server/code/panel/files.ts";
import { requireFileWriteAllowed } from "#lib/server/code/panel/gates.ts";

export const GET = agentRoute(getWorkspaceFileContentEndpoint, async (ctx) => {
	const { workspaceId, path, offset = 0, length = 0 } = ctx.query;
	await requireFilesAllowed(ctx, workspaceId);
	return toContent(await readFile(ctx, { workspaceId, path, offset, length }));
});

export const PUT = agentRoute(saveWorkspaceFileContentEndpoint, async (ctx) => {
	const { workspaceId, path, content, encoding, baseRevision } = ctx.body;
	await requireFileWriteAllowed(ctx.event, ctx.device, ctx.deviceId, workspaceId);
	const { entry } = await callOp(() =>
		saveFile(ctx, { workspaceId, path, content, encoding, baseRevision })
	);
	return { entry: toEntry(entry) };
});

export const DELETE = agentRoute(deleteWorkspaceFileEndpoint, async (ctx) => {
	const { workspaceId, path, baseRevision } = ctx.query;
	await requireDeleteAllowed(ctx, workspaceId);
	await callOp(() => deleteFile(ctx, { workspaceId, path, baseRevision }));
	return undefined;
});

export const fallback = apiMethodNotAllowed;
