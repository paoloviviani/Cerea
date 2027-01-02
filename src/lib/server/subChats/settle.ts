/** When a sub-chat's work has ended (ADR 0174): nothing under it is working or waiting. */
import { ObjectId, type Filter } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { liveReplies } from "#lib/server/api/v3/serialize/status.ts";
import { othersAtWork } from "#lib/server/code/chatWake.ts";
import { latestTurnGeneration } from "#lib/server/generation/turnLog.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { SubChatRun, SubChatRunOutcome } from "#lib/types/SubChatRun.ts";
import { branchOf, outcomeOf } from "./result.ts";

/** How long a reply that has just been stored may take to register its run. */
export const STARTING_MS = 60_000;

/** One write ends a row; false when it had ended, or no longer matches `only`. */
export async function endRun(
	id: ObjectId,
	outcome: SubChatRunOutcome,
	error?: string,
	only: Filter<SubChatRun> = {}
): Promise<boolean> {
	const now = new Date();
	const res = await collections.subChatRuns.updateOne(
		{ ...only, _id: id, state: only.state ?? { $ne: "ended" } },
		{
			$set: {
				state: "ended",
				outcome,
				...(error ? { error } : {}),
				endedAt: now,
				updatedAt: now,
			},
			$unset: { leaseUntil: "", leaseOwner: "", retryAt: "" },
		}
	);
	return res.modifiedCount > 0;
}

/**
 * Whether anything in the chat is working or waiting: a reply being written or parked on a call or
 * a question, a message of the user's on its way, a wake, or an agent session of its own.
 */
export async function subChatAtWork(
	conv: Pick<Conversation, "_id" | "messages">,
	userId: SubChatRun["userId"],
	now: Date
): Promise<boolean> {
	const conversationId = conv._id;
	if ((await liveReplies(conversationId)).size > 0) return true;
	const newest = conv.messages.at(-1);
	if (
		newest?.from === "assistant" &&
		newest.createdAt &&
		newest.createdAt.getTime() > now.getTime() - STARTING_MS &&
		!(await latestTurnGeneration(conversationId, newest.id)) &&
		!(await collections.turnStates.findOne({ conversationId, messageId: newest.id }))
	) {
		return true;
	}
	if (
		await collections.waitingMessages.countDocuments(
			{ conversationId, state: { $in: ["waiting", "sending"] } },
			{ limit: 1 }
		)
	) {
		return true;
	}
	if (
		await collections.chatWakes.countDocuments(
			{ conversationId, state: { $in: ["queued", "running"] } },
			{ limit: 1 }
		)
	) {
		return true;
	}
	return userId ? othersAtWork(userId, conversationId, [], []) : false;
}

/**
 * Ends the sub-chat's running row when its work is over. Nothing for any other chat, at the cost of
 * one indexed lookup. A row whose lease is held is starting or running: its holder settles it.
 */
export async function settleSubChat(subChatId: ObjectId, now: Date = new Date()): Promise<void> {
	const row = await collections.subChatRuns.findOne({ subChatId, state: "running" });
	if (!row || (row.leaseUntil && row.leaseUntil > now)) return;
	const conv = await collections.conversations.findOne(
		{ _id: subChatId },
		{ projection: { messages: 1 } }
	);
	if (!conv) {
		await endRun(row._id, "failed", "The sub-chat is gone.");
		return;
	}
	const branch = branchOf(conv.messages, row.messageId);
	// Not sent yet: the runner's reclaim sends it.
	if (!branch.length && !row.storedAt) return;
	if (await subChatAtWork(conv, row.userId, now)) return;
	const { outcome, error } = await outcomeOf(
		subChatId,
		branch.findLast((message) => message.from === "assistant")
	);
	await endRun(row._id, outcome, error, {
		state: "running",
		$or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }],
	});
}
