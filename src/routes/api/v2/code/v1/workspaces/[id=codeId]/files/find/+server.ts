import { filesFind } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { SEARCH_UNSUPPORTED } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";
import { error } from "@sveltejs/kit";

// Quick open (ADR 0135): fuzzy file names. Same policy, deny list and root as the explorer,
// enforced by galopin; the capability is its own.
export const GET = codeRoute(filesFind, async (ctx) => {
	const { workspaceId } = await filesGate(ctx);
	if (ctx.device.machine?.capabilities.fileSearch !== true) {
		await recordCodeAudit(ctx.event, {
			action: "files.search.refused",
			deviceId: ctx.deviceId,
			workspaceId,
		});
		error(403, SEARCH_UNSUPPORTED);
	}
	const { q, limit } = ctx.query(["q", "limit"]);
	return ctx.json(await callOp(() => ctx.link.filesFind({ workspaceId, query: q, limit })), {
		headers: { "Cache-Control": "private, no-store" },
	});
});

export const fallback = codeFallback;
