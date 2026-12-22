import { agentsMode } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(agentsMode, async (ctx) => {
	const { modeId } = await ctx.body();
	await callOp(() => ctx.link.sessionSetMode({ sessionId: ctx.params.id, modeId }));
	return { ok: true, notice: null };
});

export const fallback = codeFallback;
