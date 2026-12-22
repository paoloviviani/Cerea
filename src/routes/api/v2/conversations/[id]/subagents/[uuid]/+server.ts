import { error, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";

/**
 * What one `delegate` or `research` call of the caller's own chat did. Anything else, and anyone
 * else, is a 404. Never served through a shared link.
 */
export const GET: RequestHandler = async ({ locals, params }) => {
	const id = params.id ?? "";
	if ((!locals.user && !locals.sessionId) || !ObjectId.isValid(id)) {
		error(404, "Transcript not found");
	}
	const conversationId = new ObjectId(id);
	const owned = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!owned) error(404, "Transcript not found");
	const transcript = await collections.subAgentTranscripts.findOne(
		{ conversationId, uuid: params.uuid ?? "" },
		{ projection: { _id: 0, conversationId: 0 } }
	);
	if (!transcript) error(404, "Transcript not found");
	return superjsonResponse({ transcript });
};
