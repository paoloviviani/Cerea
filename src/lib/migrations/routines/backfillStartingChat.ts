import { ObjectId } from "mongodb";
import type { Collection } from "mongodb";
import type { AgentSessionChat } from "#lib/types/AgentWake.ts";
import { startingChat } from "#lib/server/code/startingChat.ts";
import { logger } from "#lib/server/logger.ts";

export const MIGRATION_BACKFILL_STARTING_CHAT = new ObjectId("6a3e8c1f7b2d4e9a8c5f1d63");

/**
 * Gives every `agentSessionChats` row without `startedIn` the chat that started the session, or
 * null when no chat did or it is not known (`startingChat`). `updatedAt` is left alone: it expires
 * the row. A row that fails is left without the field, which the session's next prompt fills.
 * Returns how many were filled.
 */
export async function backfillStartingChat(db: {
	agentSessionChats: Collection<AgentSessionChat>;
}): Promise<number> {
	const unfilled = { startedIn: { $exists: false } };
	let filled = 0;
	for await (const row of db.agentSessionChats.find(unfilled)) {
		try {
			const startedIn = await startingChat(row.userId, row.deviceId, row.sessionId);
			const res = await db.agentSessionChats.updateOne(
				{ _id: row._id, ...unfilled },
				{ $set: { startedIn } }
			);
			filled += res.modifiedCount;
		} catch (err) {
			logger.warn({ err: String(err) }, "[MIGRATIONS] starting chat not filled");
		}
	}
	return filled;
}
