/**
 * Tools history: the signed-in user's entries of one tool, newest first.
 *
 * `GET ?tool=transcription|extraction&before=<id>&limit=<n>`: a page of at most 20 (`limit` up to
 * 100), `before` the id of the last entry already shown; `hasMore` says whether another page follows.
 * Only the caller's own entries are ever listed.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { requireAuth } from "$lib/server/api/utils/requireAuth";
import { listToolRuns } from "$lib/server/tools/runs";

export const GET: RequestHandler = async ({ locals, url }) => {
	requireAuth(locals);
	if (!locals.user) return json({ error: "Sign in to see your history." }, { status: 401 });
	const tool = url.searchParams.get("tool");
	if (tool !== "transcription" && tool !== "extraction") {
		return json({ error: "`tool` is transcription or extraction." }, { status: 400 });
	}
	const limit = Number(url.searchParams.get("limit"));
	return json(
		await listToolRuns(locals.user._id, tool, {
			before: url.searchParams.get("before") ?? undefined,
			...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
		})
	);
};
