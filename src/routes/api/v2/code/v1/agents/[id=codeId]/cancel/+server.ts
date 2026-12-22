import { agentsCancel } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

export const POST = codeRoute(agentsCancel, async ({ link, params }) => {
	await callOp(() => link.sessionCancel({ sessionId: params.id }));
	return { ok: true };
});

export const fallback = codeFallback;
