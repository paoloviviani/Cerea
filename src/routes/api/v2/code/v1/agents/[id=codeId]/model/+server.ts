import { agentsModel } from "#lib/codeContract.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { setSessionModel } from "#lib/server/code/panel/sessions.ts";

export const POST = codeRoute(agentsModel, async (ctx) => {
	const { modelId } = await ctx.body();
	if (modelId) {
		await setSessionModel(ctx.link, ctx.deviceId, ctx.device, ctx.params.id, modelId);
	}
	return { ok: true };
});

export const fallback = codeFallback;
