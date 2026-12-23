import {
	cancelWorkspaceUploadEndpoint,
	sendWorkspaceUploadEndpoint,
	startWorkspaceUploadEndpoint,
} from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import {
	cancelUpload,
	readPiece,
	sendPiece,
	trackUpload,
	uploadOf,
} from "#lib/server/api/v3/workspaceFiles.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { beginUpload, requireUploadAllowed, uploadedPath } from "#lib/server/code/panel/upload.ts";

export const POST = agentRoute(startWorkspaceUploadEndpoint, async (ctx) => {
	const { workspaceId, dir, path, size, overwrite, mkdirs } = ctx.body;
	await requireUploadAllowed(ctx, workspaceId);
	const { uploadId } = await callOp(() =>
		beginUpload(ctx, workspaceId, { dir, path, size, overwrite, mkdirs })
	);
	trackUpload(ctx.deviceId, uploadId, workspaceId, uploadedPath(dir, path));
	return { uploadId };
});

export const PATCH = agentRoute(sendWorkspaceUploadEndpoint, async (ctx) => {
	const { workspaceId, uploadId, offset } = ctx.query;
	await requireUploadAllowed(ctx, workspaceId);
	const { request } = ctx.event;
	const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
	if (type !== "application/octet-stream") {
		throw new ApiProblem("unsupported_media_type", "Send the body as application/octet-stream.");
	}
	const upload = uploadOf(ctx.deviceId, uploadId, workspaceId);
	const bytes = await readPiece(request);
	const received = await sendPiece(ctx.link, ctx.deviceId, uploadId, upload, offset, bytes);
	return new Response(null, { status: 204, headers: { "upload-offset": String(received) } });
});

export const DELETE = agentRoute(cancelWorkspaceUploadEndpoint, async (ctx) => {
	const { workspaceId, uploadId } = ctx.query;
	await requireUploadAllowed(ctx, workspaceId);
	const upload = uploadOf(ctx.deviceId, uploadId, workspaceId);
	await cancelUpload(ctx.deviceId, uploadId, upload, () =>
		callOp(() => ctx.link.filesUploadAbort({ uploadId }))
	);
	return undefined;
});

export const fallback = apiMethodNotAllowed;
