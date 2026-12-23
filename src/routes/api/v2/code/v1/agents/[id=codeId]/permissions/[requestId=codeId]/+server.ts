import { agentsPermissionReply } from "#lib/codeContract.ts";
import { replyPermission } from "#lib/server/code/panel/approvals.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(agentsPermissionReply, async (ctx) => {
	const body = await ctx.body();
	return replyPermission(ctx, {
		...body,
		sessionId: ctx.params.id,
		requestId: ctx.params.requestId,
	});
});

export const fallback = codeFallback;
