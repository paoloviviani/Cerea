import { UrlDependency } from "#lib/types/UrlDependency.ts";
import { redirect } from "@sveltejs/kit";
import { base } from "#lib/utils/base.ts";
import { browser } from "$app/env";
import type { PageLoad } from "./$types";
import { takePendingConversation } from "#lib/utils/pendingConversation.ts";
import { ApiV3Error } from "#lib/utils/apiV3.ts";
import { page } from "$app/state";
import { loadConversation } from "#lib/utils/loadConversation.ts";

/** The chat on screen as it was last read, kept for the browser only. */
let shown: { id: string; data: Awaited<ReturnType<typeof loadConversation>> } | undefined;

export const load: PageLoad = async ({ params, depends, fetch, url }) => {
	depends(UrlDependency.Conversation);

	// A conversation created by this tab hands its payload over via a one-shot
	// seed (see pendingConversation.ts), consumed here so the first load after
	// create skips the network round trip. Every other load, including every
	// invalidate() re-run, fetches fresh data.
	if (browser) {
		const seeded = takePendingConversation(params.id);
		if (seeded) {
			shown = { id: params.id, data: seeded };
			return seeded;
		}
	}

	try {
		const data = await loadConversation(params.id, { fetch, origin: url.origin });
		if (browser) shown = { id: params.id, data };
		return data;
	} catch (err) {
		// Deleted elsewhere while open: a re-read keeps the page as it is, with the user's text.
		const gone = err instanceof ApiV3Error && err.status === 404 && err.code === "not_found";
		if (browser && gone && shown?.id === params.id && page.params.id === params.id) {
			return { ...shown.data, deleted: true };
		}
		redirect(302, `${base}/`);
	}
};
