import { agentsQuestionReply } from "#lib/codeContract.ts";
import { replyQuestion } from "#lib/server/code/panel/approvals.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(agentsQuestionReply, async (ctx) => {
	const body = await ctx.body();
	return replyQuestion(ctx.link, {
		...body,
		sessionId: ctx.params.id,
		requestId: ctx.params.requestId,
	});
});

export const fallback = codeFallback;
