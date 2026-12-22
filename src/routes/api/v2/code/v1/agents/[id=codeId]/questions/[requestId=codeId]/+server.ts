import { agentsQuestionReply } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { resolveReplyTarget } from "#lib/server/code/panel/lookup.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The user-question tool design: the SAME "accept"/"decline" vocabulary AskQuestion.svelte's own
// onanswer prop already emits (chat's own ask_user_question answers through the same two actions),
// translated here into question.reply's "answer"/"reject".
export const POST = codeRoute(agentsQuestionReply, async (ctx) => {
	const body = await ctx.body();
	const targetSessionId = await resolveReplyTarget(ctx.link, ctx.params.id, body.childSessionId);
	await callOp(() =>
		ctx.link.questionReply({
			sessionId: targetSessionId,
			requestId: ctx.params.requestId,
			decision: body.decision === "accept" ? "answer" : "reject",
			...(body.answers ? { answers: body.answers } : {}),
		})
	);
	return { ok: true };
});

export const fallback = codeFallback;
