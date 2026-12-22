import { agentsEffort } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Thinking effort (capability `efforts`): one of the model's levels, or null for its default; the
// machine sends it with every prompt.
export const POST = codeRoute(agentsEffort, async (ctx) => {
	const { effort } = await ctx.body();
	await callOp(() => ctx.link.sessionSetEffort({ sessionId: ctx.params.id, effort }));
	return { ok: true };
});

export const fallback = codeFallback;
