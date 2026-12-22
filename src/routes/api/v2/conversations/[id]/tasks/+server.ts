import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { error, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { collections } from "#lib/server/database.ts";
import { listTasks, toView } from "#lib/server/backgroundTasks/store.ts";

/** The background tasks of one of the caller's own chats (ADR 0143), without their threads. */
export const GET: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);
	const userId = locals.user?._id;
	if (!userId) error(401, "Not logged in");
	const id = params.id ?? "";
	if (!ObjectId.isValid(id)) error(400, "Invalid conversation ID");
	const conversationId = new ObjectId(id);
	const owned = await collections.conversations.findOne(
		{ _id: conversationId, userId: await ownerFilterValue(userId) },
		{ projection: { _id: 1 } }
	);
	if (!owned) error(404, "Conversation not found");
	const tasks = await listTasks(userId, conversationId);
	return superjsonResponse({ tasks: tasks.map(toView) });
};
