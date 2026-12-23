/** Where a reply stands, read from the records the web interface's liveness reads. */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { isTurnAlive, latestTurnGeneration } from "#lib/server/generation/turnLog.ts";
import type { Message } from "#lib/types/Message.ts";
import { streamErrorOf, turnStateOf } from "#lib/utils/generationState.ts";

export type ReplyStatus = "running" | "waiting" | "awaiting_input" | "done" | "stopped" | "failed";

export const isUnfinished = (status: ReplyStatus | undefined): boolean =>
	status === "running" || status === "waiting" || status === "awaiting_input";

/** Where a reply stands while it can still be written to, or undefined once it rests. */
async function unfinishedStatus(
	conversationId: ObjectId,
	messageId: string
): Promise<ReplyStatus | undefined> {
	const [live, state] = await Promise.all([
		isTurnAlive(conversationId, messageId),
		collections.turnStates.findOne({ conversationId, messageId }, { projection: { status: 1 } }),
	]);
	if (!live.alive) return undefined;
	if (state?.status === "awaiting_input") return "awaiting_input";
	return live.status === "parked" || state?.status === "waiting" ? "waiting" : "running";
}

export async function replyStatus(
	conversationId: ObjectId,
	message: Message
): Promise<ReplyStatus> {
	const unfinished = await unfinishedStatus(conversationId, message.id);
	if (unfinished) return unfinished;
	const [state, generation] = await Promise.all([
		collections.turnStates.findOne(
			{ conversationId, messageId: message.id },
			{ projection: { status: 1 } }
		),
		latestTurnGeneration(conversationId, message.id),
	]);
	return restingStatus(message, state?.status, generation?.status);
}

/** The replies of a chat that are running or waiting now. */
export async function liveReplies(conversationId: ObjectId): Promise<Map<string, ReplyStatus>> {
	const live = new Map<string, ReplyStatus>();
	for (const messageId of await maybeLiveReplies(conversationId)) {
		const status = await unfinishedStatus(conversationId, messageId);
		if (status) live.set(messageId, status);
	}
	return live;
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
 * What `restingStatus` needs besides each message, for all of a chat's replies: the newest run and
 * the turn state of each, so that a list says what the stream says.
 */
export async function turnRecords(conversationId: ObjectId) {
	const [runs, states] = await Promise.all([
		collections.generations
			.find(
				{ conversationId },
				{ projection: { messageId: 1, generationId: 1, status: 1 }, sort: { startedAt: 1 } }
			)
			.toArray(),
		collections.turnStates
			.find({ conversationId }, { projection: { messageId: 1, status: 1 } })
			.toArray(),
	]);
	return {
		runs: new Map(runs.map((run) => [run.messageId, run])),
		states: new Map(states.map((state) => [state.messageId, state.status])),
	};
}

/** The replies of a chat that may still be running: the others need no liveness check. */
async function maybeLiveReplies(conversationId: ObjectId): Promise<Set<string>> {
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
