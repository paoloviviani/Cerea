/** What a chat does to its sub-chats when it is archived or changes project: they follow it. */
import type { Filter, UpdateFilter } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { Conversation } from "#lib/types/Conversation.ts";

export type ParentChat = Pick<Conversation, "_id" | "userId" | "sessionId">;

/** The sub-chats of one chat that belong to its owner. */
export async function subChatsOf(parent: ParentChat): Promise<Filter<Conversation>> {
	return {
		parentConversationId: parent._id,
		...(parent.userId
			? { userId: await ownerFilterValue(parent.userId) }
			: { sessionId: parent.sessionId, userId: { $exists: false } }),
	};
}

export async function updateSubChats(
	parent: ParentChat,
	update: UpdateFilter<Conversation>
): Promise<void> {
	await collections.conversations.updateMany(await subChatsOf(parent), update);
}
