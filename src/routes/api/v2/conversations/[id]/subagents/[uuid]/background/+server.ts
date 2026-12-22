import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { error, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { collections } from "#lib/server/database.ts";
import { requestHandoff } from "#lib/server/backgroundTasks/liveSubAgents.ts";

/**
 * "Continue in background" on a working sub-agent card (ADR 0143): the call stops waiting and its
 * work so far becomes a background task. 404 when the call is not working (it finished, or is
 * not on this server), 409 past the per-user running limit.
 */
export const POST: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);
	const userId = locals.user?._id;
	if (!userId) error(401, "Not logged in");
	const id = params.id ?? "";
	if (!ObjectId.isValid(id)) error(400, "Invalid conversation ID");
	const owned = await collections.conversations.findOne(
		{ _id: new ObjectId(id), userId: await ownerFilterValue(userId) },
		{ projection: { _id: 1 } }
	);
	if (!owned) error(404, "Conversation not found");
	const answer = await requestHandoff(params.uuid ?? "", {
		userId: userId.toString(),
		conversationId: id,
	});
	if (!answer.ok) {
		if (answer.reason === "limit") error(409, answer.message ?? "Too many tasks are running.");
		error(404, "That sub-agent is not working any more.");
	}
	return superjsonResponse({ ok: true });
};
