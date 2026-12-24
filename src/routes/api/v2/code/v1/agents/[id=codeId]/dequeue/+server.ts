import { agentsDequeue } from "#lib/codeContract.ts";
import { markWithdrawn } from "#lib/server/code/messageOrigins.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Withdraw a follow-up that is still waiting for the running turn (capability `queue`): `id` is the
// clientMessageId it was sent with. A prompt already sent is a 404, like any capability the machine lacks.
export const POST = codeRoute(agentsDequeue, async (ctx) => {
	const { id } = await ctx.body();
	await callOp(() => ctx.link.sessionDequeue({ sessionId: ctx.params.id, id }));
	// Only once the machine has let it go: its absence from the transcript then means nothing is
	// missing from what the reviewer reads (ADR 0156).
	await markWithdrawn(
		{ userId: ctx.device.userId, deviceId: ctx.deviceId, sessionId: ctx.params.id },
		id
	);
	return { ok: true };
});

export const fallback = codeFallback;
