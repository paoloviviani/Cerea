import { error } from "@sveltejs/kit";
import { agentsReviewMarks, agentsSaveReviewMark } from "#lib/codeContract.ts";
import { listReviewMarks, saveReviewMark } from "#lib/server/code/reviewMarks.ts";
import { codeFallback, codeRoute } from "#lib/server/code/panel/route.ts";

// The user's Keep/Revert marks for one reviewed turn ("session" for the whole session).
export const GET = codeRoute(agentsReviewMarks, async (ctx) => {
	const { turn } = ctx.query(["turn"]);
	const marks = await listReviewMarks(ctx.device.userId, ctx.deviceId, ctx.params.id, turn);
	return ctx.json({ marks }, { headers: { "Cache-Control": "private, no-store" } });
});

// Save one file's review marks (replaces the row).
export const POST = codeRoute(agentsSaveReviewMark, async (ctx) => {
	const body = await ctx.body();
	const saved = await saveReviewMark(ctx.device.userId, ctx.deviceId, ctx.params.id, body);
	if (!saved) error(429, "This session already holds as many review marks as it may.");
	return { ok: true };
});

export const fallback = codeFallback;
