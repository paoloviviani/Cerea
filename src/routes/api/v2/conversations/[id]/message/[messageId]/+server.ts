import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { resolveConversation } from "#lib/server/api/utils/resolveConversation.ts";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { ObjectId } from "mongodb";

export const DELETE: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);

	const id = params.id ?? "";
	const messageId = params.messageId ?? "";

	const conversation = await resolveConversation(id, locals);

	if (!conversation.messages.map((m) => m.id).includes(messageId)) {
		error(404, "Message not found");
	}

	const filteredMessages = conversation.messages
		.filter(
			(message) =>
				!(message.id === messageId) && message.ancestors && !message.ancestors.includes(messageId)
		)
		.map((message) => {
			if (message.children && message.children.includes(messageId)) {
				message.children = message.children.filter((child) => child !== messageId);
			}
			return message;
		});

	const res = await collections.conversations.updateOne(
		{ _id: new ObjectId(conversation._id), ...ownerCondition(locals) },
		{ $set: { messages: filteredMessages } }
	);

	if (res.modifiedCount === 0) {
		error(500, "Deleting message failed");
	}

	// The project's memory base holds the whole-thread transcript, now stale:
	// drop it so a later search cannot return the deleted text. The next turn
	// re-indexes the remainder (or clears it, when nothing worth retrieving
	// is left).
	if ("projectId" in conversation && conversation.projectId) {
		const { deleteDerived } = await import("#lib/server/knowledge/deleteDerived.ts");
		await deleteDerived({ conversationId: new ObjectId(conversation._id) });
	}

	return superjsonResponse({ success: true });
};
