import { error, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { regenerateChatTitle } from "#lib/server/conversation/manage.ts";

/**
 * Regenerate a chat's title (the sidebar's "Regenerate title"). Owner only.
 * A title the user typed is never replaced: 409, whether it was typed before
 * the call or while the model was working.
 */
export const POST: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);

	const id = params.id ?? "";
	if (!ObjectId.isValid(id)) error(400, "Invalid conversation ID");
	return superjsonResponse({ title: await regenerateChatTitle(locals, new ObjectId(id)) });
};
