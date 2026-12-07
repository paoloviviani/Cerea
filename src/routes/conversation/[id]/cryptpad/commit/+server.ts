import type { RequestHandler } from "./$types";
import { error, json } from "@sveltejs/kit";
import { ownConversation } from "$lib/server/cryptpad/access";
import { commitWorkingCopy } from "$lib/server/cryptpad/store";

/** The pane closed the editor: the working copy becomes a version. Nothing stored: no-op. */
export const POST: RequestHandler = async ({ params, locals, url }) => {
	const name = url.searchParams.get("name") ?? "";
	if (!name) error(400, "Invalid request");
	const conversationId = await ownConversation(locals, params.id, name);
	return json({ result: await commitWorkingCopy(conversationId, name) });
};
