import { filesStatus } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const GET = codeRoute(filesStatus, async (ctx) => {
	const { workspaceId } = await filesGate(ctx);
	return await callOp(() => ctx.link.filesStatus({ workspaceId }));
});

export const fallback = codeFallback;
