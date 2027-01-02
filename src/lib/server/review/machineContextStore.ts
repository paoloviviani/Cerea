/**
 * The real records behind `machineContext.ts` (ADR 0156): the prompt origins Cerea stored when it
 * sent each prompt, the chat that started or last prompted a session, and a conversation's current
 * branch with each message's stamped origin.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import {
	hasUserRecordBesides,
	hasWithdrawn,
	lastChatOf,
	sessionOrigins,
} from "#lib/server/code/messageOrigins.ts";
import { sessionApprovals } from "#lib/server/code/approvalRecords.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { buildSubtree } from "#lib/utils/tree/buildSubtree.ts";
import type { Message } from "#lib/types/Message.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import { ASK_USER_QUESTION_TOOL_NAME } from "#lib/server/askUserQuestion.ts";
import { isUnseenFile, pasteMarks, withAttachedLine, withPictureLine } from "./context";
import type { BranchMessages, ContextStore } from "./machineContext";
import { userMessagesOf } from "./runHistory";

/** A call of the chat's question card (or its result): what the user answered is not read. */
function isQuestion(u: MessageUpdate): boolean {
	const named = u as { call?: { name?: string }; result?: { call?: { name?: string } } };
	return (
		u.type === MessageUpdateType.Tool &&
		(named.call?.name === ASK_USER_QUESTION_TOOL_NAME ||
			named.result?.call?.name === ASK_USER_QUESTION_TOOL_NAME)
	);
}

/**
 * The user messages on a conversation's current branch: the path from the root to its newest
 * message, as `buildSubtree` builds the prompt. Only the fields part 1 reads are fetched.
 * `leafId` is the chat's own turn (the message that called `agent_start` or `agent_send`): the path
 * goes on to the newest message that came after it, so a later "don't" is read. When it is absent,
 * or no longer in the conversation, the newest message is the leaf. `unread` is set when the user
 * wrote after that turn outside the path read (an edit of an earlier message, say; with no known
 * turn, anywhere outside it), attached a file that is not an image (a line says so), or the path
 * holds a question card, whose answer is not read.
 */
export async function branchMessagesOf(
	userId: ObjectId,
	conversationId: ObjectId,
	leafId?: string
): Promise<BranchMessages> {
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
				"messages.files.mime": 1,
				"messages.updates.type": 1,
				"messages.updates.call.name": 1,
				"messages.updates.result.call.name": 1,
			},
		}
	);
	const all = conv?.messages ?? [];
	const turn = leafId ? all.findIndex((m) => m.id === leafId) : -1;
	const leaf =
		turn < 0 ? all.at(-1) : (all.findLast((m) => m.ancestors?.includes(all[turn].id)) ?? all[turn]);
	if (!conv || !leaf) return [];
	const path = buildSubtree(conv as { messages: Message[]; rootMessageId?: string }, leaf.id);
	const files = path
		.filter((m) => m.from === "user")
		.map((m) => (m.files ?? []).filter((f) => isUnseenFile(f.mime ?? "")).length);
	const pictures = path
		.filter((m) => m.from === "user")
		.map((m, i) => (m.files ?? []).length - files[i]);
	// Nothing tracks what was pasted into a chat message, so one of more than one line may hold it.
	const out: BranchMessages = userMessagesOf(path).map((m, i) => ({
		...m,
		...pasteMarks(undefined, m.text),
		...(pictures[i] && !m.text.trim() ? { unsure: true } : {}),
		text: withPictureLine(withAttachedLine(m.text, files[i]), pictures[i]),
	}));
	const read = new Set(path.map((m) => m.id));
	out.userIds = all.filter((m) => m.from === "user").map((m) => m.id);
	if (
		// `turn` is -1 with no known turn: then anything the user wrote off the path counts.
		all.slice(turn + 1).some((m) => m.from === "user" && !read.has(m.id)) ||
		files.some((n) => n > 0) ||
		path.some((m) => m.updates?.some(isQuestion))
	) {
		out.unread = true;
	}
	return out;
}

export const realContextStore: ContextStore = {
	records: sessionOrigins,
	approvals: sessionApprovals,
	newerUserWords: async (userId, { deviceId, sessionIds, records, waiting, chat }) => {
		if (await hasUserRecordBesides(userId, deviceId, sessionIds, records)) return true;
		// A waiting prompt the request showed was taken back since.
		if (await hasWithdrawn(userId, deviceId, sessionIds, waiting ?? [])) return true;
		if (!chat) return false;
		const newer = await collections.conversations.findOne(
			{
				_id: chat.conversationId,
				userId: await ownerFilterValue(userId),
				messages: {
					$elemMatch: {
						from: "user",
						origin: { $nin: ["wake", "chat"] },
						id: { $nin: chat.userIds },
					},
				},
			},
			{ projection: { _id: 1 } }
		);
		return !!newer;
	},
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
