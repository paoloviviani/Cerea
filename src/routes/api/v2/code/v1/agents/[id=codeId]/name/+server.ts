import { agentsName } from "#lib/codeContract.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { renameSession } from "#lib/server/code/panel/sessions.ts";

export const POST = codeRoute(agentsName, async (ctx) => {
	const { name } = await ctx.body();
	await renameSession(ctx.link, ctx.params.id, name);
	return { ok: true as const };
});

export const fallback = codeFallback;
