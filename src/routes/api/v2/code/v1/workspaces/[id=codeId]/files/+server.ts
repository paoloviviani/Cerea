import { filesList } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(filesList, async (ctx) => {
	const { workspaceId, relPath } = await filesGate(ctx);
	const { ignored } = ctx.query(["ignored"]);
	return await callOp(() => ctx.link.filesList({ workspaceId, path: relPath, ignored }));
});

export const fallback = codeFallback;
