import { UrlDependency } from "#lib/types/UrlDependency.ts";
import { redirect } from "@sveltejs/kit";
import { base } from "#lib/utils/base.ts";
import { browser } from "$app/env";
import type { PageLoad } from "./$types";
import { takePendingConversation } from "#lib/utils/pendingConversation.ts";
import { loadConversation } from "#lib/utils/loadConversation.ts";

export const load: PageLoad = async ({ params, depends, fetch, url }) => {
	depends(UrlDependency.Conversation);

	// A conversation created by this tab hands its payload over via a one-shot
	// seed (see pendingConversation.ts), consumed here so the first load after
	// create skips the network round trip. Every other load, including every
	// invalidate() re-run, fetches fresh data.
	if (browser) {
		const seeded = takePendingConversation(params.id);
		if (seeded) {
			return seeded;
		}
	}

	try {
		return await loadConversation(params.id, { fetch, origin: url.origin });
	} catch {
		redirect(302, `${base}/`);
	}
};
