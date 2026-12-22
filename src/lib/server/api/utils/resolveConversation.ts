import { collections } from "#lib/server/database.ts";
import { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { convertLegacyConversation } from "#lib/utils/tree/convertLegacyConversation.ts";
import { error } from "@sveltejs/kit";

/**
 * Resolve an owned conversation by id, with the auth check.
 *
 * Returns the conversation with legacy fields converted.
 */
export async function resolveConversation(id: string, locals: App.Locals) {
	try {
		new ObjectId(id);
	} catch {
		error(400, "Invalid conversation ID format");
	}

	const conversation = await collections.conversations.findOne({
		_id: new ObjectId(id),
		...ownerCondition(locals),
	});

	if (!conversation) {
		const conversationExists =
			(await collections.conversations.countDocuments({
				_id: new ObjectId(id),
			})) !== 0;

		if (conversationExists) {
			error(403, "You don't have access to this conversation.");
		}

		error(404, "Conversation not found.");
	}

	return {
		...conversation,
		...convertLegacyConversation(conversation),
	};
}
