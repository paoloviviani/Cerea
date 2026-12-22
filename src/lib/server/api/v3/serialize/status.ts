/** Where a reply stands, read from the records the web interface's liveness reads. */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { isTurnAlive, latestTurnGeneration } from "#lib/server/generation/turnLog.ts";
import type { Message } from "#lib/types/Message.ts";
import { streamErrorOf, turnStateOf } from "#lib/utils/generationState.ts";

export type ReplyStatus = "running" | "waiting" | "awaiting_input" | "done" | "stopped" | "failed";

export const isUnfinished = (status: ReplyStatus | undefined): boolean =>
	status === "running" || status === "waiting" || status === "awaiting_input";

export async function replyStatus(
	conversationId: ObjectId,
	message: Message
): Promise<ReplyStatus> {
	const [live, state, generation] = await Promise.all([
		isTurnAlive(conversationId, message.id),
		collections.turnStates.findOne(
			{ conversationId, messageId: message.id },
			{ projection: { status: 1 } }
		),
		latestTurnGeneration(conversationId, message.id),
	]);
	if (live.alive) {
		if (state?.status === "awaiting_input") return "awaiting_input";
		return live.status === "parked" || state?.status === "waiting" ? "waiting" : "running";
	}
	return restingStatus(message, state?.status, generation?.status);
}

/** A reply nothing is writing any more. */
export function restingStatus(
	message: Message,
	turnState?: string,
	generation?: string
): ReplyStatus {
	if (message.interrupted) return "stopped";
	const state = turnState ?? turnStateOf(message)?.state;
	if (generation === "error" || state === "failed" || streamErrorOf(message)) return "failed";
	return generation === "interrupted" ? "stopped" : "done";
}

/**
 * What `restingStatus` needs besides each message, for a page of them: the newest run and the turn
 * state of each, so that a list says what the stream says.
 */
export async function turnRecords(conversationId: ObjectId, messageIds: string[]) {
	const [runs, states] = await Promise.all([
		collections.generations
			.find(
				{ conversationId, messageId: { $in: messageIds } },
				{ projection: { messageId: 1, status: 1 }, sort: { startedAt: 1 } }
			)
			.toArray(),
		collections.turnStates
			.find(
				{ conversationId, messageId: { $in: messageIds } },
				{ projection: { messageId: 1, status: 1 } }
			)
			.toArray(),
	]);
	return {
		runs: new Map(runs.map((run) => [run.messageId, run.status])),
		states: new Map(states.map((state) => [state.messageId, state.status])),
	};
}

/** The replies of a chat that may still be running: the others need no liveness check. */
export async function maybeLiveReplies(conversationId: ObjectId): Promise<Set<string>> {
	const [running, parked, waiting] = await Promise.all([
		collections.generations
			.find({ conversationId, status: "running" }, { projection: { messageId: 1 } })
			.toArray(),
		collections.parkedCalls
			.find(
				{ conversationId, status: { $in: ["waiting", "resuming"] } },
				{ projection: { messageId: 1 } }
			)
			.toArray(),
		collections.turnStates
			.find(
				{ conversationId, status: { $in: ["waiting", "awaiting_input"] } },
				{ projection: { messageId: 1 } }
			)
			.toArray(),
	]);
	return new Set([...running, ...parked, ...waiting].map((row) => row.messageId));
}
