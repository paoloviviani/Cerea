import { agentsCompact } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Manual context compaction ("Compact now", M3). `unsupported` (the backend has no `compact`
// capability) surfaces as a 404 through `callOp`, same as any other capability the machine lacks.
export const POST = codeRoute(agentsCompact, async ({ link, params }) => {
	await callOp(() => link.sessionCompact({ sessionId: params.id }));
	return { ok: true };
});

export const fallback = codeFallback;
