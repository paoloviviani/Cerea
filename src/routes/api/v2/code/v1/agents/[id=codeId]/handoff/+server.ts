import { agentsHandoff } from "#lib/codeContract.ts";
import { handoffSession } from "#lib/server/code/panel/handoff.ts";
import { toSession } from "#lib/server/code/panel/mappers.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(agentsHandoff, async (ctx) => {
	const body = await ctx.body();
	const { session, deviceId } = await handoffSession(
		ctx.event.locals,
		ctx.device,
		ctx.link,
		ctx.params.id,
		body
	);
	return { agent: toSession(session), deviceId };
});

export const fallback = codeFallback;
