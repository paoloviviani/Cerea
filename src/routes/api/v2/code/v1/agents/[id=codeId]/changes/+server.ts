import { agentsChanges } from "#lib/codeContract.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { sessionChanges } from "#lib/server/code/panel/sessions.ts";

export const GET = codeRoute(agentsChanges, async (ctx) => {
	const { messageId } = ctx.query(["messageId"]);
	return sessionChanges(ctx.link, ctx.device, ctx.params.id, messageId);
});

export const fallback = codeFallback;
