import { workspacesArchive } from "#lib/codeContract.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { archiveWorkspace } from "#lib/server/code/panel/workspaces.ts";

export const POST = codeRoute(workspacesArchive, async (ctx) => {
	const body = await ctx.body();
	await archiveWorkspace(ctx.link, ctx.params.id, body);
	return { ok: true };
});

export const fallback = codeFallback;
