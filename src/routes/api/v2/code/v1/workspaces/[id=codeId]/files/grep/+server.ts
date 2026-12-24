import { filesGrep } from "#lib/codeContract.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { filesGate, requireSearchAllowed } from "#lib/server/code/panel/files.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// Search in files (ADR 0135): the lines are file content, so never cached.
export const GET = codeRoute(filesGrep, async (ctx) => {
	const { workspaceId } = await filesGate(ctx);
	await requireSearchAllowed(ctx, workspaceId);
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
