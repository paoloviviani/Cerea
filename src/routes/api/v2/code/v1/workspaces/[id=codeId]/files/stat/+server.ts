import { filesStat } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(filesStat, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	return await callOp(() => ctx.link.filesStat({ workspaceId, path: relPath }));
});

export const fallback = codeFallback;
