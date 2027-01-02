/** Stopping what a chat handed off. Not wired to Stop yet. */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { liveReplies } from "#lib/server/api/v3/serialize/status.ts";
import { stopReply } from "#lib/server/generation/stopReply.ts";
import { endRun } from "./settle.ts";

/** Ends the rows of a chat, or of one of its replies, as stopped, and stops what is being written. */
export async function stopRuns(input: {
	parentConversationId: ObjectId;
	parentMessageId?: string;
}): Promise<void> {
	const rows = await collections.subChatRuns
		.find({
			parentConversationId: input.parentConversationId,
			...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
			state: { $ne: "ended" },
		})
		.toArray();
	for (const row of rows) {
		// A queued row has nothing to stop: what the sub-chat writes now is another row's or the user's.
		if (await endRun(row._id, "stopped", undefined, { state: "queued" })) continue;
		// Ended first: a run that is only just starting looks at its row and stops itself.
		if (!(await endRun(row._id, "stopped", undefined, { state: "running" }))) continue;
		await stopSubChatReplies(row.subChatId);
	}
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
