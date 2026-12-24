import { toolRunPage } from "#lib/server/api/v3/tools.ts";
import type { PageServerLoad } from "./$types";

/** The first page of the user's history for this tool (newest first); the rest is "Show more". */
export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) return { history: { runs: [], nextCursor: null } };
	return { history: await toolRunPage(locals.user._id, "transcription") };
};
