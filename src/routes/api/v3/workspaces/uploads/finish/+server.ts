import { finishWorkspaceUploadEndpoint } from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { toEntry } from "#lib/server/api/v3/serialize/workspaceFiles.ts";
import { finishUpload, uploadOf } from "#lib/server/api/v3/workspaceFiles.ts";
import { commitUpload, requireUploadAllowed } from "#lib/server/code/panel/upload.ts";

export const POST = agentRoute(finishWorkspaceUploadEndpoint, async (ctx) => {
	const { workspaceId, uploadId } = ctx.body;
	await requireUploadAllowed(ctx, workspaceId);
	const upload = uploadOf(ctx.deviceId, uploadId, workspaceId);
	const entry = await finishUpload(ctx.deviceId, uploadId, upload, () =>
		commitUpload(ctx, workspaceId, uploadId, upload.path)
	);
	return { entry: toEntry(entry) };
});

export const fallback = apiMethodNotAllowed;
