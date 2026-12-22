import { workspacesArchive } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(workspacesArchive, async (ctx) => {
	const body = await ctx.body();
	await callOp(() =>
		ctx.link.workspaceArchive({
			workspaceId: ctx.params.id,
			...(body.removeWorktree ? { removeWorktree: true } : {}),
			...(body.force ? { force: true } : {}),
		})
	);
	return { ok: true };
});

export const fallback = codeFallback;
