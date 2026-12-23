import { finishWorkspaceUploadEndpoint } from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { toEntry } from "#lib/server/api/v3/serialize/workspaceFiles.ts";
import { forgetUpload, uploadOf } from "#lib/server/api/v3/workspaceFiles.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { commitUpload, requireUploadAllowed } from "#lib/server/code/panel/upload.ts";
import { OpError } from "#lib/types/machineProtocol.ts";

export const POST = agentRoute(finishWorkspaceUploadEndpoint, async (ctx) => {
	const { workspaceId, uploadId } = ctx.body;
	await requireUploadAllowed(ctx, workspaceId);
	const upload = uploadOf(ctx.deviceId, uploadId, workspaceId);
	if (!upload.entry) {
		const { entry } = await callOp(async () => {
			try {
				return await commitUpload(ctx, workspaceId, uploadId, upload.path);
			} catch (err) {
				// The computer dropped it, whatever it refused; a lost answer it may not have.
				if (err instanceof OpError && err.code !== "unavailable") {
					forgetUpload(ctx.deviceId, uploadId);
				}
				throw err;
			}
		});
		upload.entry = entry;
	}
	return { entry: toEntry(upload.entry) };
});

export const fallback = apiMethodNotAllowed;
