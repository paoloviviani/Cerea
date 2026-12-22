import { gitUnstage } from "#lib/codeContract.ts";
import { gitWrite } from "#lib/server/code/panel/git.ts";
import { requireGitAllowed } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Behind the save gates (deployment switch, `fileWrite` capability and policy) as well as git's own.
export const POST = codeRoute(gitUnstage, async (ctx) => {
	const workspaceId = ctx.params.id;
	await requireGitAllowed(ctx.event, ctx.device, ctx.deviceId, workspaceId, true);
	const body = await ctx.body();
	return gitWrite(ctx, "unstage", () => ctx.link.gitUnstage({ workspaceId, ...body }));
});

export const fallback = codeFallback;
