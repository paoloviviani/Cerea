/** Stopping what a chat handed off, and letting go of it. Stop is not wired to it yet. */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { liveReplies } from "#lib/server/api/v3/serialize/status.ts";
import { cancelTask } from "#lib/server/backgroundTasks/store.ts";
import { forgetSession } from "#lib/server/code/chatWake.ts";
import { stopReply } from "#lib/server/generation/stopReply.ts";
import { holdWaitingMessages } from "#lib/server/generation/waitingMessages.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { SubChatRun } from "#lib/types/SubChatRun.ts";
import { branchOf } from "./result.ts";
import { endRun } from "./settle.ts";

/** The row's newest reply; `finished` leaves out one still being written. */
async function replyId(row: SubChatRun, finished = false): Promise<{ resultMessageId?: string }> {
	const conv = await collections.conversations.findOne(
		{ _id: row.subChatId },
		{
			projection: {
				"messages.id": 1,
				"messages.from": 1,
				"messages.children": 1,
				"messages.origin": 1,
			},
		}
	);
	const live = finished ? await liveReplies(row.subChatId) : undefined;
	const reply = branchOf(conv?.messages ?? [], row.messageId).findLast(
		(message) => message.from === "assistant" && !live?.has(message.id)
	);
	return reply ? { resultMessageId: reply.id } : {};
}

const openRows = (filter: Partial<SubChatRun>) =>
	collections.subChatRuns.find({ ...filter, state: { $ne: "ended" } }).toArray();

/** Ends the rows of a chat, or of one of its replies, as stopped, and stops their work. */
export async function stopRuns(input: {
	parentConversationId: ObjectId;
	parentMessageId?: string;
}): Promise<void> {
	const rows = await openRows({
		parentConversationId: input.parentConversationId,
		...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
	});
	for (const row of rows) {
		// Ended first: a run that is only just starting looks at its row and stops itself.
		const before = await endRun(row._id, "stopped", undefined, {}, await replyId(row));
		// A queued row has nothing to stop: what the sub-chat writes now is another row's or the user's.
		if (before?.state !== "running") continue;
		if (await stillHandedOff(row)) await keepStopped(before);
	}
}

/** Whether the chat still has the parent the row's work was handed off by. */
export const stillHandedOff = async (row: SubChatRun): Promise<boolean> =>
	(await collections.conversations.countDocuments(
		{ _id: row.subChatId, parentConversationId: row.parentConversationId },
		{ limit: 1 }
	)) > 0;

/** Ends a sub-chat's rows without stopping anything: it is the user's own chat from now on. */
export async function releaseRuns(subChatId: ObjectId): Promise<void> {
	for (const row of await openRows({ subChatId })) {
		await endRun(
			row._id,
			"stopped",
			"The user kept the sub-chat as a chat of their own.",
			{},
			{ ...(await replyId(row, true)), released: true }
		);
	}
}

/** Nothing under a stopped sub-chat may start it again: not only the reply being written. */
async function keepStopped({ subChatId: conversationId, userId }: SubChatRun): Promise<void> {
	await holdWaitingMessages(conversationId);
	if (userId) {
		const sessions = await collections.agentSessionChats
			.find({
				userId: await ownerFilterValue(userId),
				conversationId,
				stopped: { $ne: true },
			})
			.toArray();
		// It may go on working on its computer; it no longer wakes the chat.
		for (const { deviceId, sessionId } of sessions) {
			await forgetSession(userId, deviceId, sessionId, conversationId);
		}
		const tasks = await collections.backgroundTasks
			.find(
				{ conversationId, state: { $in: ["running", "needs_user", "interrupted"] } },
				{ projection: { userId: 1 } }
			)
			.toArray();
		for (const task of tasks) await cancelTask(task.userId, task._id);
	}
	// A claimed wake that has not counted its run yet finds its row gone and starts nothing.
	await collections.chatWakes.deleteMany({
		conversationId,
		$or: [{ state: "queued" }, { state: "running", ranAt: { $exists: false } }],
	});
	await stopSubChatReplies(conversationId);
}

export async function stopSubChatReplies(subChatId: ObjectId): Promise<void> {
	const live = await liveReplies(subChatId);
	if (!live.size) return;
	const conv = await collections.conversations.findOne(
		{ _id: subChatId },
		{ projection: { messages: 1 } }
	);
	for (const message of conv?.messages ?? []) {
		if (live.has(message.id)) await stopReply(subChatId, message);
	}
}
