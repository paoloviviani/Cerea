/**
 * The one stream of everything that happens to a user (ADR 0169, section 8): ids and states, no
 * text. Each source reads its own records, so the stream is right whether or not a doorbell
 * arrived (ADR 0160): doorbells only make it look sooner. Agent sessions (step 3) are one more
 * source here: a field of the snapshot and an event kind of their own.
 */
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { keysOfUser, ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { sseResponse, type SseWriter } from "#lib/server/sse.ts";
import { doorbellWaiter, getBus, pollInterval } from "#lib/server/bus/index.ts";
import { chatsChannel, liveChannelsFor } from "#lib/server/bus/channels.ts";
import { authTimeFresh } from "#lib/server/code/stepUp.ts";
import { schedulesEnabled } from "#lib/server/schedules/limits.ts";
import { openAsks } from "./approvals.ts";
import { onAccessEnded, takeStreamSlot } from "./streams.ts";

/** The client reconnects, and its token is checked again. */
const LIFETIME_MS = 10 * 60_000;
const HEARTBEAT_MS = 15_000;
/** Doorbells may not drive sweeps closer together than this. */
const MIN_GAP_MS = 1_000;
/** A record written while a sweep ran is read again by the next one. */
const SLACK_MS = 5_000;
/** The conversation list is read whole, so seldom unless something says it changed. */
const CHATS_POLL_MS = { up: 60_000, down: 15_000 };

const ACTIVE_REPLY = ["running", "waiting", "awaiting_input"];
const ACTIVE_TASK = ["running", "needs_user"];

type Send = (event: string, data: unknown) => void;

interface Source {
	/** Reads again and sends what changed. */
	sweep(send: Send): Promise<void>;
}

function replies(locals: App.Locals, changed: () => void) {
	const known = new Map<string, { status: string; at: number; ids: object }>();
	let since = new Date(Date.now() - SLACK_MS);
	const read = async () => {
		const from = since;
		since = new Date(Date.now() - SLACK_MS);
		const docs = await collections.turnStates
			.find(
				{
					$and: [
						ownerCondition(locals),
						{ $or: [{ status: { $in: ACTIVE_REPLY as never[] } }, { updatedAt: { $gt: from } }] },
					],
				},
				{ projection: { conversationId: 1, messageId: 1, status: 1, updatedAt: 1 } }
			)
			.toArray();
		const events: object[] = [];
		const seen = new Set<string>();
		for (const doc of docs) {
			const ids = { conversationId: doc.conversationId.toString(), messageId: doc.messageId };
			const key = `${ids.conversationId}:${ids.messageId}`;
			seen.add(key);
			const active = ACTIVE_REPLY.includes(doc.status);
			const at = doc.updatedAt.getTime();
			const before = known.get(key);
			known.set(key, { status: doc.status, at, ids });
			// A finished reply that finished again between two looks is another end.
			if (before?.status === doc.status && (active || before.at === at)) continue;
			events.push({ ...ids, state: doc.status });
		}
		for (const key of known.keys()) if (!seen.has(key)) known.delete(key);
		return events;
	};
	return {
		async snapshot() {
			await read();
			return [...known.values()]
				.filter((reply) => ACTIVE_REPLY.includes(reply.status))
				.map((reply) => ({ ...reply.ids, state: reply.status }));
		},
		async sweep(send: Send) {
			const events = await read();
			for (const event of events) send("reply", event);
			if (events.length) changed();
		},
	};
}

function approvals(locals: App.Locals) {
	let known = new Map<string, string>();
	const read = async () =>
		new Map(
			(await openAsks(locals)).map(({ row }) => [row.elicitationId, row.conversationId.toString()])
		);
	return {
		async snapshot() {
			known = await read();
			return [...known].map(([id, conversationId]) => ({ id, conversationId }));
		},
		async sweep(send: Send) {
			const now = await read();
			for (const [id, conversationId] of now) {
				if (!known.has(id)) send("approval", { id, conversationId, state: "open" });
			}
			for (const [id, conversationId] of known) {
				if (!now.has(id)) send("approval", { id, conversationId, state: "closed" });
			}
			known = now;
		},
	};
}

function tasks(locals: App.Locals) {
	const known = new Map<string, { conversationId: string; state: string }>();
	let since = new Date(Date.now() - SLACK_MS);
	const read = async () => {
		const events: object[] = [];
		if (!locals.user) return events;
		const from = since;
		since = new Date(Date.now() - SLACK_MS);
		const docs = await collections.backgroundTasks
			.find(
				{
					userId: await ownerFilterValue(locals.user._id),
					$or: [{ state: { $in: ACTIVE_TASK as never[] } }, { updatedAt: { $gt: from } }],
				},
				{ projection: { conversationId: 1, state: 1 } }
			)
			.toArray();
		const seen = new Set<string>();
		for (const doc of docs) {
			const id = doc._id.toString();
			seen.add(id);
			const value = { conversationId: doc.conversationId.toString(), state: doc.state };
			if (known.get(id)?.state !== doc.state) events.push({ id, ...value });
			known.set(id, value);
		}
		for (const id of known.keys()) if (!seen.has(id)) known.delete(id);
		return events;
	};
	return {
		async snapshot() {
			await read();
			return [...known]
				.filter(([, task]) => ACTIVE_TASK.includes(task.state))
				.map(([id, task]) => ({ id, ...task }));
		},
		async sweep(send: Send) {
			for (const event of await read()) send("task", event);
		},
	};
}

/** Schedules need a recent sign-in wherever they are shown, so here too. */
function scheduleRuns(locals: App.Locals) {
	let known: Map<string, number> | undefined;
	return {
		async sweep(send: Send) {
			const user = locals.user;
			if (!user || !schedulesEnabled() || !authTimeFresh(locals.authTime)) return;
			const rows = await collections.schedules
				.find(
					{ userId: await ownerFilterValue(user._id), lastRunAt: { $exists: true } },
					{ projection: { lastRunAt: 1, lastStatus: 1 } }
				)
				.toArray();
			const now = new Map<string, number>();
			for (const row of rows) {
				const id = row._id.toString();
				const at = row.lastRunAt as Date;
				now.set(id, at.getTime());
				if (known && known.get(id) !== at.getTime()) {
					send("schedule_run", { scheduleId: id, status: row.lastStatus, at });
				}
			}
			known = now;
		},
	};
}

function conversationList(locals: App.Locals) {
	let known: Map<string, { title: string; archived: boolean }> | undefined;
	return {
		async sweep(send: Send) {
			const rows = await collections.conversations
				.find(ownerCondition(locals), { projection: { title: 1, archivedAt: 1 } })
				.toArray();
			const now = new Map(
				rows.map((row) => [
					row._id.toString(),
					{ title: row.title, archived: Boolean(row.archivedAt) },
				])
			);
			if (known) {
				const changed = (conversationId: string, change: string) =>
					send("conversation", { conversationId, change });
				for (const [id, conv] of now) {
					const before = known.get(id);
					if (!before) changed(id, "created");
					else {
						if (before.title !== conv.title) changed(id, "renamed");
						if (before.archived !== conv.archived) {
							changed(id, conv.archived ? "archived" : "unarchived");
						}
					}
				}
				for (const id of known.keys()) if (!now.has(id)) changed(id, "deleted");
			}
			known = now;
		},
	};
}

export interface EventTimings {
	minGapMs?: number;
	grantCheckMs?: number;
}

async function feed(locals: App.Locals, sse: SseWriter, timings: EventTimings) {
	const owner = locals.user ? { userId: locals.user._id } : { sessionId: locals.sessionId };
	// Rows of a re-keyed user ring under any of their keys.
	const owners = locals.user ? keysOfUser(locals.user).map((userId) => ({ userId })) : [owner];
	const chats = chatsChannel(owner);

	let listChanged = false;
	sse.onClose(getBus().subscribe(chats, () => (listChanged = true)));
	const bell = doorbellWaiter([...new Set([...owners.flatMap(liveChannelsFor), chats])], sse);

	const conversations = conversationList(locals);
	// A finished reply may have titled its conversation.
	const reply = replies(locals, () => (listChanged = true));
	const approval = approvals(locals);
	const task = tasks(locals);
	const schedules = scheduleRuns(locals);
	const sources: Source[] = [reply, approval, task, schedules];
	const send: Send = (event, data) => sse.send(event, data);

	// The list and the schedules are read first: they are only compared with, never sent.
	await conversations.sweep(send);
	let listReadAt = Date.now();
	await schedules.sweep(send);
	const [r, a, t] = await Promise.all([reply.snapshot(), approval.snapshot(), task.snapshot()]);
	send("snapshot", { replies: r, approvals: a, tasks: t });

	let lastSweep = Date.now();
	while (!sse.closed) {
		await bell.wait(() => pollInterval("liveFeed"));
		if (sse.closed) break;
		const gap = lastSweep + (timings.minGapMs ?? MIN_GAP_MS) - Date.now();
		if (gap > 0) await sse.sleep(gap);
		if (sse.closed) break;
		lastSweep = Date.now();
		for (const source of sources) await source.sweep(send);
		const due = CHATS_POLL_MS[getBus().isUp() ? "up" : "down"];
		if (listChanged || Date.now() - listReadAt >= due) {
			listChanged = false;
			listReadAt = Date.now();
			await conversations.sweep(send);
		}
	}
}

export function eventStream(
	request: Request,
	locals: App.Locals,
	timings: EventTimings = {}
): Response {
	const release = takeStreamSlot(locals);
	return sseResponse(
		request.signal,
		async (sse) => {
			sse.onClose(release);
			sse.onClose(onAccessEnded(locals, () => sse.close(), timings.grantCheckMs));
			try {
				await feed(locals, sse, timings);
			} catch (err) {
				// The client reconnects and gets a new snapshot.
				logger.warn({ err }, "api_events_failed");
			}
		},
		{ lifetimeMs: LIFETIME_MS, idleHeartbeat: { afterMs: HEARTBEAT_MS } }
	);
}
