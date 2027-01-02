/** Ending a row (ADR 0174). */
import { ObjectId, type Filter } from "mongodb";
import { collections } from "#lib/server/database.ts";
import type { SubChatRun, SubChatRunOutcome } from "#lib/types/SubChatRun.ts";
import { subChatAtWork } from "./atWork.ts";
import { branchOf, outcomeOf, replyOf } from "./result.ts";

/** One write ends a row and answers it as it was; null when it had ended or no longer matches. */
export function endRun(
	id: ObjectId,
	outcome: SubChatRunOutcome,
	error?: string,
	only: Filter<SubChatRun> = {},
	extra: Pick<SubChatRun, "resultMessageId" | "sessionsUnread" | "released"> = {}
): Promise<SubChatRun | null> {
	const now = new Date();
	return collections.subChatRuns.findOneAndUpdate(
		{ ...only, _id: id, state: only.state ?? { $ne: "ended" } },
		{
			$set: {
				...extra,
				state: "ended",
				outcome,
				...(error ? { error } : {}),
				endedAt: now,
				updatedAt: now,
			},
			$unset: { leaseUntil: "", leaseOwner: "", retryAt: "" },
		},
		{ returnDocument: "before" }
	);
}

/** Deletes a row one of whose chats is gone: there is nobody to tell and nothing to read. */
export async function deleteOrphan(
	row: Pick<SubChatRun, "_id" | "subChatId" | "parentConversationId">
): Promise<boolean> {
	const ids = [row.subChatId, row.parentConversationId];
	if ((await collections.conversations.countDocuments({ _id: { $in: ids } })) === ids.length) {
		return false;
	}
	await collections.subChatRuns.deleteOne({ _id: row._id });
	return true;
}

/**
 * Ends the sub-chat's running row when its work is over. Nothing for any other chat, at the cost of
 * one indexed lookup. A row whose lease is held is starting or running: its holder settles it.
 */
export async function settleSubChat(subChatId: ObjectId, now: Date = new Date()): Promise<void> {
	const row = await collections.subChatRuns.findOne({ subChatId, state: "running" });
	if (!row || (row.leaseUntil && row.leaseUntil > now)) return;
	if (await deleteOrphan(row)) return;
	const work = await subChatAtWork(subChatId, row, now);
	if (work.atWork) return;
	const branch = branchOf(work.messages ?? [], row.messageId);
	// Not sent yet: the runner's reclaim sends it.
	if (!branch.length && !row.storedAt) return;
	const last = branch.findLast((message) => message.from === "assistant");
	const reply = last && (await replyOf(subChatId, last.id));
	const { outcome, error } = await outcomeOf(subChatId, reply);
	await endRun(
		row._id,
		outcome,
		error,
		{ state: "running", $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
		{
			...(reply ? { resultMessageId: reply.id } : {}),
			...(work.sessionsUnread ? { sessionsUnread: true } : {}),
		}
	);
}
