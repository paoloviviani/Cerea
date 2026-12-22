import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { resolveConversation } from "#lib/server/api/utils/resolveConversation.ts";
import { deleteMessageSubtree, storeAsTree } from "#lib/server/conversation/messageStore.ts";
import { ObjectId } from "mongodb";

export const DELETE: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);

	const id = params.id ?? "";
	const messageId = params.messageId ?? "";

	const conversation = await resolveConversation(id, locals);

	if (!conversation.messages.map((m) => m.id).includes(messageId)) {
		error(404, "Message not found");
	}

	// Stored as a tree first: the delete works on the stored messages, not on this read.
	const convId = new ObjectId(conversation._id);
	await storeAsTree(convId);
	if (!(await deleteMessageSubtree(convId, messageId))) {
		error(500, "Deleting message failed");
	}

	// The project's memory base holds the whole-thread transcript, now stale:
	// drop it so a later search cannot return the deleted text. The next turn
	// re-indexes the remainder (or clears it, when nothing worth retrieving
	// is left). A branch with no text was never in it, and leaves it alone.
	const hadText = conversation.messages.some(
		(m) =>
			(m.id === messageId || m.ancestors?.includes(messageId)) &&
			(m.from === "user" || m.from === "assistant") &&
			m.content.trim()
	);
	if (hadText && "projectId" in conversation && conversation.projectId) {
		const { deleteDerived } = await import("#lib/server/knowledge/deleteDerived.ts");
		await deleteDerived({ conversationId: new ObjectId(conversation._id) });
	}

	return superjsonResponse({ success: true });
};
