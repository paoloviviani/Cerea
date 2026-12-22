import { agentsName } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(agentsName, async (ctx) => {
	const { name } = await ctx.body();
	await callOp(() => ctx.link.sessionRename({ sessionId: ctx.params.id, title: name }));
	return { ok: true as const };
});

export const fallback = codeFallback;
