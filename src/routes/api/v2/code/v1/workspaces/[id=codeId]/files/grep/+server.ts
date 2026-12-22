import { error } from "@sveltejs/kit";
import { filesGrep } from "#lib/codeContract.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate } from "#lib/server/code/panel/files.ts";
import { SEARCH_UNSUPPORTED } from "#lib/server/code/panel/gates.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Search in files (ADR 0135): the lines are file content, so never cached.
export const GET = codeRoute(filesGrep, async (ctx) => {
	const { workspaceId } = await filesGate(ctx);
	if (ctx.device.machine?.capabilities.fileSearch !== true) {
		await recordCodeAudit(ctx.event, {
			action: "files.search.refused",
			deviceId: ctx.deviceId,
			workspaceId,
		});
		error(403, SEARCH_UNSUPPORTED);
	}
	const {
		q,
		glob,
		regex,
		case: caseSensitive,
		limit,
	} = ctx.query(["q", "glob", "regex", "case", "limit"]);
	return ctx.json(
		await callOp(() =>
			ctx.link.filesGrep({
				workspaceId,
				pattern: q,
				regex,
				caseSensitive,
				...(glob ? { glob } : {}),
				limit,
			})
		),
		{ headers: { "Cache-Control": "private, no-store" } }
	);
});

export const fallback = codeFallback;
