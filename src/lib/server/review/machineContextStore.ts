/**
 * The real records behind `machineContext.ts` (ADR 0156): the prompt origins Cerea stored when it
 * sent each prompt, the chat that started or last prompted a session, and a conversation's current
 * branch with each message's stamped origin.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { lastChatOf, originsOf } from "#lib/server/code/messageOrigins.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { buildSubtree } from "#lib/utils/tree/buildSubtree.ts";
import type { Message } from "#lib/types/Message.ts";
import type { UserMessageInput } from "./context";
import type { ContextStore } from "./machineContext";
import { userMessagesOf } from "./runHistory";

/**
 * The user messages on a conversation's current branch: the path from the root to its newest
 * message, as `buildSubtree` builds the prompt. Only the fields part 1 reads are fetched.
 * `leafId` is the chat's own turn (the message that called `agent_start` or `agent_send`); when it
 * is absent, or no longer in the conversation, the newest message is the leaf.
 */
export async function branchMessagesOf(
	userId: ObjectId,
	conversationId: ObjectId,
	leafId?: string
): Promise<UserMessageInput[]> {
	const conv = await collections.conversations.findOne(
		{ _id: conversationId, userId: await ownerFilterValue(userId) },
		{
			projection: {
				rootMessageId: 1,
				"messages.id": 1,
				"messages.ancestors": 1,
				"messages.from": 1,
				"messages.content": 1,
				"messages.origin": 1,
				"messages.createdAt": 1,
			},
		}
	);
	const leaf =
		(leafId ? conv?.messages?.find((m) => m.id === leafId) : undefined) ?? conv?.messages?.at(-1);
	if (!conv || !leaf) return [];
	return userMessagesOf(
		buildSubtree(conv as { messages: Message[]; rootMessageId?: string }, leaf.id)
	);
}

export const realContextStore: ContextStore = {
	origins: originsOf,
	chatOf: async (userId, deviceId, sessionId) => {
		const row = await collections.agentSessionChats.findOne(
			{ userId: await ownerFilterValue(userId), deviceId, sessionId },
			{ projection: { conversationId: 1 } }
		);
		const last = await lastChatOf(userId, deviceId, sessionId);
		const conversationId = row?.conversationId ?? last?.conversationId;
		if (!conversationId) return null;
		// The recorded turn is only known for the chat that sent the newest prompt.
		const leaf = last?.conversationId.equals(conversationId) ? last.chatMessageId : undefined;
		return { conversationId, ...(leaf ? { messageId: leaf } : {}) };
	},
	branchMessages: branchMessagesOf,
};
