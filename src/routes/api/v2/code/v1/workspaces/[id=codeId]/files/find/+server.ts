import { filesFind } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate, requireSearchAllowed } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Quick open (ADR 0135): fuzzy file names. Same policy, deny list and root as the explorer,
// enforced by galopin; the capability is its own.
export const GET = codeRoute(filesFind, async (ctx) => {
	const { workspaceId } = await filesGate(ctx);
	await requireSearchAllowed(ctx, workspaceId);
	const { q, limit } = ctx.query(["q", "limit"]);
	return ctx.json(await callOp(() => ctx.link.filesFind({ workspaceId, query: q, limit })), {
		headers: { "Cache-Control": "private, no-store" },
	});
});

export const fallback = codeFallback;
