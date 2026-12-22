import { agentsRevert } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Retry and rollback (capability `revert`): roll the session back to just before one of its user
// messages, or undo that before the next prompt. `unsupported` surfaces as a 404 and a mid-turn
// session as a 400, through `callOp` like every other op.
export const POST = codeRoute(agentsRevert, async (ctx) => {
	const { messageId } = await ctx.body();
	await callOp(() => ctx.link.sessionRevert({ sessionId: ctx.params.id, messageId }));
	return { ok: true };
});

export const fallback = codeFallback;
