import { filesDownload } from "#lib/codeContract.ts";
import { filesGate, openDownload } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Any file's bytes, as a download.
export const GET = codeRoute(filesDownload, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const { stream, headers } = await openDownload(ctx, workspaceId, relPath);
	return new Response(stream, { headers });
});

export const fallback = codeFallback;
