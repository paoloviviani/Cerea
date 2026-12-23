import { filesRaw } from "#lib/codeContract.ts";
import { BYTES_HEADERS, filesGate, readImage } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(filesRaw, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const { bytes, mime } = await readImage(ctx, workspaceId, relPath);
	return new Response(bytes, {
		headers: { "content-type": mime, "content-disposition": "inline", ...BYTES_HEADERS },
	});
});

export const fallback = codeFallback;
