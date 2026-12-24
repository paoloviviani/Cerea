import { filesZip } from "#lib/codeContract.ts";
import { filesGate, openZip } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// A folder as a zip: files policy only.
export const GET = codeRoute(filesZip, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const { stream, headers } = await openZip(ctx, workspaceId, relPath);
	return new Response(stream, { headers });
});

export const fallback = codeFallback;
