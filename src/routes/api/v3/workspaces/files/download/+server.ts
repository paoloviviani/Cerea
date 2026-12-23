import { downloadWorkspaceFileEndpoint } from "#lib/api/v3/workspaceFiles.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { rasterType } from "#lib/server/api/v3/workspaceFiles.ts";
import {
	BYTES_HEADERS,
	openDownload,
	openZip,
	readImage,
	requireFilesAllowed,
} from "#lib/server/code/panel/files.ts";

export const GET = agentRoute(downloadWorkspaceFileEndpoint, async (ctx) => {
	const { workspaceId, path, as } = ctx.query;
	await requireFilesAllowed(ctx, workspaceId);
	// Nothing reads the body of a HEAD: ask the computer for nothing.
	if (ctx.event.request.method === "HEAD") return new Response(null, { headers: BYTES_HEADERS });
	if (as === "image") {
		const { bytes, mime } = await readImage(ctx, workspaceId, path, rasterType);
		return new Response(bytes, {
			headers: {
				"content-type": mime,
				"content-disposition": "inline",
				"content-length": String(bytes.length),
				...BYTES_HEADERS,
			},
		});
	}
	const open = as === "zip" ? openZip : openDownload;
	const { stream, headers } = await open(ctx, workspaceId, path);
	return new Response(stream, { headers });
});

export const fallback = apiMethodNotAllowed;
