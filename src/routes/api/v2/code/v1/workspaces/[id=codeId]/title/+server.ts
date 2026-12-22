import { workspacesTitle } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(workspacesTitle, async (ctx) => {
	const { title } = await ctx.body();
	if (!title) return { title: null };
	const { workspace } = await callOp(() =>
		ctx.link.workspaceRename({ workspaceId: ctx.params.id, title })
	);
	return { title: workspace.name };
});

export const fallback = codeFallback;
