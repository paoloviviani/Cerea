import { listToolRuns } from "$lib/server/tools/runs";
import type { PageServerLoad } from "./$types";

/** The first page of the user's history for this tool (newest first); the rest is "Show more". */
export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) return { history: { runs: [], hasMore: false } };
	return { history: await listToolRuns(locals.user._id, "transcription") };
};
