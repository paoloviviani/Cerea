import type { z } from "zod";
import type { regenerateTitleEndpoint } from "#lib/api/v3/conversations.ts";
import { apiV3 } from "#lib/utils/apiV3.ts";

/**
 * Ask the server to write a chat's title again ("Regenerate title" in a chat's
 * menu). Resolves with the new title; rejects with a message that is fit to
 * show (the server's own words: a title the user typed is never replaced).
 */
export async function regenerateChatTitle(id: string): Promise<string> {
	const { title } = await apiV3<z.infer<typeof regenerateTitleEndpoint.response>>(
		`/conversations/${encodeURIComponent(id)}/title`,
		{ method: "POST" }
	);
	return title;
}
