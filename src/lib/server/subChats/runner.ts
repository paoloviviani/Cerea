/**
 * The queue that runs a sub-chat's reply on the server (ADR 0174): one `subChatRuns` row for each
 * hand-off, claimed by a lease, started as a chat turn (`schedules/chatTurn.ts`) under the ids the
 * row was made with, and ended by `settle.ts`. Nothing queues a row yet. See docs/dev/sub-chats.md.
 */
import { ObjectId, type Filter } from "mongodb";
import { m } from "#lib/paraglide/messages.js";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { onExit } from "#lib/server/exitHandler.ts";
import { every, keepAlive, lease, type JobFields } from "#lib/server/jobs/index.ts";
import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import {
	inOwnersLocale,
	MAX_TOKEN_WAITS,
	rebuildIdentity,
} from "#lib/server/generation/parkedSweeper.ts";
import { deferDelayMs } from "#lib/server/generation/roundJoin.ts";
import { reapAfterMs } from "#lib/server/generation/reaper.ts";
import { httpRefusal, turnLimitReached, type Refuse } from "#lib/server/generation/startTurn.ts";
import {
	driveTurn,
	httpMessage,
	releaseTurnSlot,
	takeTurnSlot,
} from "#lib/server/schedules/chatTurn.ts";
import type { SubChatRun } from "#lib/types/SubChatRun.ts";
import { randomUUID } from "#lib/utils/randomUuid.ts";
import { endRun, settleSubChat, subChatAtWork } from "./settle.ts";
import { stopSubChatReplies } from "./stop.ts";

export const subChatRunConfig = {
	tickMs: 10_000,
	leaseMs: 2 * 60_000,
	/** Starts that may die with their process before the row is given up. */
	maxAttempts: 3,
};

/**
 * Sub-chats one user may have at work at once, over all chats; the rest queue. When background
 * tasks go, `BACKGROUND_TASKS_MAX_PER_USER` takes this role.
 */
export const maxRunningSubChatsPerUser = (): number => 6;

const LEASE: JobFields = { until: "leaseUntil", owner: "leaseOwner", unset: true };

export type NewSubChatRun = Pick<
	SubChatRun,
	| "parentConversationId"
	| "parentMessageId"
	| "toolCallId"
	| "toolUuid"
	| "subChatId"
	| "userId"
	| "sessionId"
	| "authTime"
	| "heldToSignIn"
	| "task"
	| "unattended"
>;

/** Queues a task for a sub-chat. The same call made again is answered the row it made. */
export async function queueRun(input: NewSubChatRun): Promise<SubChatRun> {
	const now = new Date();
	const row: SubChatRun = {
		...input,
		...(input.userId ? { userId: await writeOwnerKey(input.userId) } : {}),
		_id: new ObjectId(),
		messageId: randomUUID(),
		replyId: randomUUID(),
		state: "queued",
		attempts: 0,
		createdAt: now,
		updatedAt: now,
	};
	try {
		await collections.subChatRuns.insertOne(row);
	} catch (err) {
		if ((err as { code?: number }).code !== 11000) throw err;
		const made = await collections.subChatRuns.findOne({ toolUuid: input.toolUuid });
		if (made) return made;
		throw err;
	}
	kick();
	return row;
}

type Owner = Pick<SubChatRun, "userId" | "sessionId">;

async function ownedBy(owner: Owner): Promise<Filter<SubChatRun>> {
	return owner.userId
		? { userId: await ownerFilterValue(owner.userId) }
		: { sessionId: owner.sessionId, userId: { $exists: false } };
}

/** The owner's places in use: rows starting or being run, and sub-chats with a reply being written. */
async function placesTaken(owner: Owner, now: Date): Promise<number> {
	const rows = await collections.subChatRuns
		.find(
			{ ...(await ownedBy(owner)), state: "running" },
			{ projection: { subChatId: 1, leaseUntil: 1 } }
		)
		.toArray();
	const held = rows.filter((row) => row.leaseUntil && row.leaseUntil > now);
	const others = rows.filter((row) => !held.includes(row)).map((row) => row.subChatId);
	if (!others.length) return held.length;
	const writing = await collections.generations
		.find(
			{
				conversationId: { $in: others },
				status: "running",
				lastHeartbeatAt: { $gt: new Date(now.getTime() - reapAfterMs()) },
			},
			{ projection: { conversationId: 1 } }
		)
		.toArray();
	return held.length + new Set(writing.map((run) => run.conversationId.toString())).size;
}

const isStored = async (row: SubChatRun): Promise<boolean> =>
	Boolean(row.storedAt) ||
	(await collections.conversations.countDocuments(
		{ _id: row.subChatId, "messages.id": row.messageId },
		{ limit: 1 }
	)) > 0;

/** Rows whose holder died: one already sent is left to `settle`, any other goes back in the queue. */
async function reclaim(now: Date): Promise<void> {
	const rows = await collections.subChatRuns
		.find({ state: "running", leaseUntil: { $lte: now } })
		.toArray();
	for (const row of rows) {
		const where = { _id: row._id, state: "running" as const, leaseUntil: row.leaseUntil };
		const free = { leaseUntil: "" as const, leaseOwner: "" as const };
		if (await isStored(row)) {
			await collections.subChatRuns.updateOne(where, {
				$set: { storedAt: row.storedAt ?? now, updatedAt: now },
				$unset: free,
			});
		} else if (row.attempts >= subChatRunConfig.maxAttempts) {
			await endRun(row._id, "interrupted", undefined, where);
		} else {
			await collections.subChatRuns.updateOne(where, {
				$set: { state: "queued", updatedAt: now },
				$unset: { ...free, startedAt: "" },
			});
		}
	}
}

/** A claimed row back in the queue. Not an attempt: nothing died. */
async function putBack(
	row: SubChatRun,
	holder: string,
	delayMs: number,
	count?: "tokenWaits" | "deferrals"
): Promise<void> {
	const now = new Date();
	await collections.subChatRuns.updateOne(
		{ _id: row._id, state: "running", leaseOwner: holder },
		{
			$set: {
				state: "queued",
				updatedAt: now,
				...(delayMs ? { retryAt: new Date(now.getTime() + delayMs) } : {}),
			},
			$inc: { attempts: -1, ...(count ? { [count]: 1 } : {}) },
			$unset: { leaseUntil: "", leaseOwner: "", startedAt: "" },
		}
	);
	if (delayMs) kick(delayMs);
}

/**
 * Sends a claimed row's task to its sub-chat. Resolves once the task is stored, or not going to be;
 * `ended` then resolves when the turn has ended or parked.
 */
async function start(row: SubChatRun, holder: string): Promise<{ ended: Promise<void> }> {
	const stopBeating = keepAlive(Math.floor(subChatRunConfig.leaseMs / 3), () =>
		lease.renew(
			collections.subChatRuns,
			LEASE,
			{ _id: row._id, state: "running" },
			{ owner: holder, ttlMs: subChatRunConfig.leaseMs }
		)
	);
	const done = () => {
		stopBeating();
		releaseTurnSlot();
	};
	const end = (error: string) =>
		endRun(row._id, "failed", error, { state: "running", leaseOwner: holder });
	/** The turn is over for this holder: the lease goes, and the row ends if nothing is left. */
	const handOver = async () => {
		await lease.release(collections.subChatRuns, LEASE, { _id: row._id }, { owner: holder });
		await settleSubChat(row.subChatId);
	};
	const nothing = { ended: Promise.resolve() };
	let why: Parameters<Refuse>[0] | undefined;
	try {
		const conv = await collections.conversations.findOne(
			{ _id: row.subChatId, parentConversationId: row.parentConversationId },
			{ projection: { messages: 1 } }
		);
		if (!conv) {
			await end("The sub-chat is gone.");
			done();
			return nothing;
		}
		if (await isStored(row)) {
			await collections.subChatRuns.updateOne(
				{ _id: row._id, leaseOwner: holder },
				{ $set: { storedAt: new Date() } }
			);
			await handOver();
			done();
			return nothing;
		}
		const who = { userId: row.userId, sessionId: row.sessionId };
		const { locals, unavailable } = await rebuildIdentity(who);
		if (unavailable === "later" && (row.tokenWaits ?? 0) < MAX_TOKEN_WAITS) {
			await putBack(row, holder, deferDelayMs(row.tokenWaits ?? 0), "tokenWaits");
			done();
			return nothing;
		}
		if (unavailable) {
			await end(
				await inOwnersLocale(who, () =>
					unavailable === "sign_in"
						? m["chat.errors.resume_sign_in"]()
						: m["chat.errors.resume_provider_unreachable"]()
				)
			);
			done();
			return nothing;
		}
		const ip = `subchat:${(row.userId ?? row.sessionId ?? "").toString()}`;
		const later = () => putBack(row, holder, deferDelayMs(row.deferrals ?? 0), "deferrals");
		// Asked first: a refused send is still counted against the user's messages a minute.
		if ((await turnLimitReached(locals, ip, conv, 1))?.reason === "rate_limited") {
			await later();
			done();
			return nothing;
		}
		const parent = await collections.conversations.findOne(
			{ _id: row.parentConversationId },
			{ projection: { messages: { $elemMatch: { id: row.parentMessageId } } } }
		);
		try {
			const turn = await driveTurn({
				user: locals.user,
				token: locals.token,
				locals,
				ip,
				sessionId: locals.sessionId || `subchat:${row.subChatId.toString()}`,
				conversationId: row.subChatId,
				parentMessageId: conv.messages.at(-1)?.id,
				userMessageId: row.messageId,
				assistantMessageId: row.replyId,
				text: row.task,
				timezone: parent?.messages?.[0]?.timezone ?? "UTC",
				signIn:
					row.heldToSignIn && (row.sessionId || row.authTime)
						? { sessionId: row.sessionId, authTime: row.authTime }
						: undefined,
				scheduledRun: row.unattended
					? { permissionMode: row.unattended.permissionMode, turnKind: "chat" }
					: { permissionMode: "allow", parkApprovals: true, turnKind: "chat" },
				refuse: (reason, status, message) => {
					why = reason;
					return httpRefusal(reason, status, message);
				},
				begun: async () => {
					const mine = await collections.subChatRuns.countDocuments({
						_id: row._id,
						state: "running",
					});
					// Stopped while the task was being stored.
					if (!mine) await stopSubChatReplies(row.subChatId);
				},
			});
			await collections.subChatRuns.updateOne({ _id: row._id }, { $set: { storedAt: new Date() } });
			return {
				ended: turn.ended
					.then(handOver)
					.catch((err) => logger.error({ err }, "[sub-chats] could not end a turn"))
					.finally(() => {
						done();
						kick();
					}),
			};
		} catch (err) {
			const { status, message } = httpMessage(err);
			if (await isStored(row)) await handOver();
			else if (status === 429 && why !== "too_many_messages") await later();
			else if (status !== undefined) await end(message);
			// Anything else is tried again once the lease runs out.
			else throw err;
			done();
			return nothing;
		}
	} catch (err) {
		done();
		throw err;
	}
}

/** Queued rows, oldest first, for as long as their owners, sub-chats and the process have room. */
async function startQueued(now: Date): Promise<Promise<void>[]> {
	const turns: Promise<void>[] = [];
	const fullUsers: NonNullable<SubChatRun["userId"]>[] = [];
	const fullSessions: string[] = [];
	const busy: ObjectId[] = [];
	const full = (owner: Owner & Pick<SubChatRun, "subChatId">) => {
		// The row too, so that the loop ends whatever a row says of its owner.
		busy.push(owner.subChatId);
		if (owner.userId) fullUsers.push(owner.userId);
		else if (owner.sessionId) fullSessions.push(owner.sessionId);
	};
	for (;;) {
		const row = await collections.subChatRuns.findOne(
			{
				state: "queued",
				retryAt: { $not: { $gt: now } },
				subChatId: { $nin: busy },
				$nor: [
					{ userId: { $in: fullUsers } },
					{ userId: { $exists: false }, sessionId: { $in: fullSessions } },
				],
			},
			{ sort: { createdAt: 1, _id: 1 } }
		);
		if (!row) return turns;
		if ((await placesTaken(row, now)) >= maxRunningSubChatsPerUser()) {
			full(row);
			continue;
		}
		const conv = await collections.conversations.findOne(
			{ _id: row.subChatId },
			{ projection: { messages: 1 } }
		);
		if (
			(await collections.subChatRuns.countDocuments(
				{ subChatId: row.subChatId, state: "running" },
				{ limit: 1 }
			)) ||
			(conv && (await subChatAtWork(conv, row.userId, now)))
		) {
			busy.push(row.subChatId);
			continue;
		}
		if (!takeTurnSlot()) return turns;
		const holder = new ObjectId().toHexString();
		let claimed: SubChatRun | null = null;
		try {
			claimed = await collections.subChatRuns.findOneAndUpdate(
				{ _id: row._id, state: "queued" },
				lease.take(LEASE, holder, now, subChatRunConfig.leaseMs, {
					set: { state: "running", startedAt: now, updatedAt: now },
					inc: { attempts: 1 },
				}),
				{ returnDocument: "after" }
			);
		} catch (err) {
			// Another process is running this sub-chat's other row.
			if ((err as { code?: number }).code !== 11000) {
				releaseTurnSlot();
				throw err;
			}
		}
		if (!claimed) {
			releaseTurnSlot();
			busy.push(row.subChatId);
			continue;
		}
		// Counted again with the claim made, as a task's start is: of two processes racing for the
		// last place, the later sees both and gives its row back.
		if ((await placesTaken(row, now)) > maxRunningSubChatsPerUser()) {
			await putBack(claimed, holder, 0);
			releaseTurnSlot();
			full(row);
			continue;
		}
		try {
			turns.push((await start(claimed, holder)).ended);
		} catch (err) {
			logger.error({ err, runId: row._id.toString() }, "[sub-chats] could not start a run");
		}
	}
}

/**
 * One pass: takes back what died, ends what is over, starts what is queued. Resolves once the
 * started tasks are stored, with one promise for each turn.
 */
export async function runSubChatPass(now: Date = new Date()): Promise<Promise<void>[]> {
	await reclaim(now);
	const rows = await collections.subChatRuns
		.find(
			{ state: "running", leaseUntil: { $not: { $gt: now } } },
			{ projection: { subChatId: 1 } }
		)
		.toArray();
	for (const row of rows) {
		await settleSubChat(row.subChatId, now).catch((err) =>
			logger.error({ err, runId: row._id.toString() }, "[sub-chats] could not settle a run")
		);
	}
	return startQueued(now);
}

let started = false;
const timers = new Set<ReturnType<typeof setTimeout>>();

/** A pass in this process soon, rather than at the next tick. */
function kick(delayMs = 0): void {
	if (!started) return;
	const timer = setTimeout(() => {
		timers.delete(timer);
		runSubChatPass().catch((err) => logger.error({ err }, "[sub-chats] pass failed"));
	}, delayMs + 5);
	timer.unref?.();
	timers.add(timer);
}

export class SubChatRunner {
	private static instance: SubChatRunner | undefined;

	private constructor() {
		const stop = every(subChatRunConfig.tickMs, () => runSubChatPass(), "[sub-chats] tick failed");
		started = true;
		onExit(() => {
			stop();
			started = false;
			for (const timer of timers) clearTimeout(timer);
		});
	}

	public static getInstance(): SubChatRunner {
		if (!SubChatRunner.instance) SubChatRunner.instance = new SubChatRunner();
		return SubChatRunner.instance;
	}
}
