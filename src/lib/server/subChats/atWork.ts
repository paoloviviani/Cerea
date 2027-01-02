/**
 * Whether anything under a sub-chat is working or waiting (ADR 0174), on what is on record: a
 * session counts while its computer is away or in another process, unlike in the wake's delay.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { liveReplies } from "#lib/server/api/v3/serialize/status.ts";
import { agentFeedOnline, agentFeedStates } from "#lib/server/code/agentFeed.ts";
import { wakeConfig, wakesAvailable } from "#lib/server/code/chatWake.ts";
import { latestTurnGeneration } from "#lib/server/generation/turnLog.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { endIsHeld } from "#lib/server/push/watch.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import type { Message } from "#lib/types/Message.ts";
import type { SubChatRun } from "#lib/types/SubChatRun.ts";

/** How long a reply that has just been stored may take to register its run. */
const STARTING_MS = 60_000;
/** A computer that says idle is believed after this: the end's wake is queued a moment later. */
const IDLE_GRACE_MS = 30_000;
/** A session whose computer is not heard is waited for as long as a wake waits for its chat. */
const unheardLimitMs = () => wakeConfig.maxWaitMs;

/** When this process first saw each session idle, by `agentSessionChats` id. */
const idleSince = new Map<string, number>();
const MAX_IDLE_KEPT = 1_000;

type Run = Pick<SubChatRun, "_id" | "userId" | "unheard">;

export type Work =
	| { atWork: true }
	/** `messages` is absent when the chat is gone; only what places a message is read of each. */
	| { atWork: false; messages?: Message[]; sessionsUnread: boolean };

async function agentSessions(run: Run, conversationId: ObjectId, now: Date) {
	let outstanding = false;
	let unread = false;
	if (!run.userId || !wakesAvailable()) return { outstanding, unread };
	const rows = await collections.agentSessionChats
		.find(
			{ userId: await ownerFilterValue(run.userId), conversationId, stopped: { $ne: true } },
			{ projection: { deviceId: 1, sessionId: 1, answered: 1, updatedAt: 1 } }
		)
		.toArray();
	for (const row of rows) {
		const key = row._id.toString();
		const state = agentFeedStates(row.deviceId).get(row.sessionId);
		const busy =
			state === "running" || state === "waiting_approval" || endIsHeld(row.deviceId, row.sessionId);
		const online = agentFeedOnline(row.deviceId);
		if (online && run.unheard?.[key]) {
			await collections.subChatRuns.updateOne(
				{ _id: run._id },
				{ $unset: { [`unheard.${key}`]: "" } }
			);
		}
		if (busy || row.answered) {
			idleSince.delete(key);
			outstanding ||= busy;
		} else if (online) {
			const seen = idleSince.get(key) ?? now.getTime();
			if (idleSince.size >= MAX_IDLE_KEPT) {
				idleSince.delete(idleSince.keys().next().value as string);
			}
			idleSince.set(key, seen);
			// A prompt just sent may not show in the feed yet.
			const since = Math.max(seen, row.updatedAt.getTime());
			outstanding ||= now.getTime() - since < IDLE_GRACE_MS;
		} else {
			const since = run.unheard?.[key];
			if (!since) {
				await collections.subChatRuns.updateOne(
					{ _id: run._id, [`unheard.${key}`]: { $exists: false } },
					{ $set: { [`unheard.${key}`]: now } }
				);
			}
			if (!since || now.getTime() - since.getTime() < unheardLimitMs()) outstanding = true;
			else unread = true;
		}
	}
	return { outstanding, unread };
}

/**
 * Read in the order work moves (a reply, what it leaves running, that one's wake, a message sent
 * into the chat, the reply to it), so that nothing passes behind the reader.
 */
export async function subChatAtWork(conversationId: ObjectId, run: Run, now: Date): Promise<Work> {
	const busy: Work = { atWork: true };
	if ((await liveReplies(conversationId)).size > 0) return busy;
	const sessions = await agentSessions(run, conversationId, now);
	if (sessions.outstanding) return busy;
	const running = await collections.backgroundTasks.countDocuments(
		{ conversationId, state: "running" },
		{ limit: 1 }
	);
	if (running) return busy;
	const wakes = await collections.chatWakes.countDocuments(
		// With schedules off a queued wake never runs.
		{ conversationId, state: { $in: schedulesEnabled() ? ["queued", "running"] : ["running"] } },
		{ limit: 1 }
	);
	if (wakes) return busy;
	const waiting = await collections.waitingMessages.countDocuments(
		{ conversationId, state: { $in: ["waiting", "sending"] } },
		{ limit: 1 }
	);
	if (waiting) return busy;
	const conv = await collections.conversations.findOne(
		{ _id: conversationId },
		{
			projection: {
				"messages.id": 1,
				"messages.from": 1,
				"messages.createdAt": 1,
				"messages.children": 1,
				"messages.origin": 1,
			},
		}
	);
	const newest = conv?.messages.at(-1);
	if (
		newest?.from === "assistant" &&
		newest.createdAt &&
		newest.createdAt.getTime() > now.getTime() - STARTING_MS &&
		!(await latestTurnGeneration(conversationId, newest.id)) &&
		!(await collections.turnStates.findOne({ conversationId, messageId: newest.id }))
	) {
		return busy;
	}
	if ((await liveReplies(conversationId)).size > 0) return busy;
	return { atWork: false, messages: conv?.messages, sessionsUnread: sessions.unread };
}
