import { agentsDequeue } from "#lib/codeContract.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { withdrawPrompt } from "#lib/server/code/panel/sessions.ts";

export const POST = codeRoute(agentsDequeue, async (ctx) => {
	const { id } = await ctx.body();
	await withdrawPrompt(ctx.link, ctx.deviceId, ctx.device, ctx.params.id, id);
	return { ok: true };
});

export const fallback = codeFallback;
