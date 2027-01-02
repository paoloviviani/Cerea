/**
 * Deleting the sessions a deleted chat owned (`agentSessionRemovals`). The rows are written before
 * the chat goes and stay until the computer has confirmed, so nothing is forgotten while a computer
 * is off: it waits with no limit and runs when the computer is back. While a row waits, its session
 * is hidden from every list, with the sessions that one started. Nothing is sent for a row whose
 * chat still exists.
 *
 * The computer links live in one process (the panel assumes one replica), so an instance takes
 * only the rows of computers connected to it; the lease keeps two instances off one row.
 */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { claim, every, type JobFields } from "#lib/server/jobs/index.ts";
import { agentFeedHide, agentFeedOwnLinks } from "#lib/server/code/agentFeed.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { deleteCodeSession } from "#lib/server/code/deleteSession.ts";
import {
	isMachineOnline,
	MachineLink,
	subscribeDeviceConnection,
} from "#lib/server/code/machines.ts";
import {
	releaseOwnedSessions,
	sessionKey,
	sessionLinks,
	startedFrom,
	unownedExpiry,
} from "#lib/server/code/ownedSessions.ts";
import { listingMayLack, lookUpSession } from "#lib/server/code/sessionRemoval.ts";
import { codeAgentsAllowedFor, codeAgentsEnabled } from "#lib/server/codeEnabled.ts";
import {
	deviceOwnerKeys,
	ownerFilterValue,
	ownerMatch,
	writeOwnerKey,
} from "#lib/server/identity/personKey.ts";
import type { AgentSessionRemoval } from "#lib/types/AgentSessionRemoval.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { OpError, type Session } from "#lib/types/machineProtocol.ts";

const PASS_MS = 30_000;
/** The first retry, doubled after each failure, up to `RETRY_MAX_MS`. */
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
/** How long a delete may go on failing, the computer online, before the session is left. */
export const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
/** How long any partial listing holds a delete: it may hide a session started on another agent. */
const HIDDEN_CHILD_WAIT_MS = 20 * 60_000;
/** Engines that never give a session id out again. */
const NEVER_REUSE = new Set(["opencode", "vibe", "acp:@agentclientprotocol/claude-agent-acp"]);

const retryDelay = (attempts: number) =>
	Math.min(RETRY_FIRST_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
/** How long one instance has a row to itself: longer than its deletes can take. */
const LEASE_MS = 5 * 60_000;

const FIELDS: JobFields = { until: "nextTryAt", attempts: "attempts" };

export type ChatSessions = "delete" | "keep";

export interface DeletingChats {
	/** Absent means keep. */
	agents?: ChatSessions;
	/** Called when there are sessions to delete, before anything is touched: may refuse. */
	beforeDeletingSessions?: () => void;
}

/**
 * Deletes chats with `remove`, and settles what happens to the sessions they own: queued to be
 * deleted (`agents: "delete"`, for a user who has coding agents) or left as ordinary sessions.
 * The queue is written first; when that fails nothing is deleted.
 */
export async function deletingChats<T>(
	locals: App.Locals,
	chatIds: ObjectId[],
	{ agents = "keep", beforeDeletingSessions }: DeletingChats,
	remove: () => Promise<T>
): Promise<T> {
	const userId = locals.user?._id;
	if (!userId || !chatIds.length) return remove();
	const queued =
		agents === "delete" && codeAgentsEnabled() && (await codeAgentsAllowedFor(locals))
			? await queueOwnedSessions(userId, chatIds, beforeDeletingSessions)
			: [];
	let result: T;
	try {
		result = await remove();
	} catch (err) {
		// What is left of the chats keeps its sessions; what went anyway has its rows settled.
		const left = await collections.conversations
			.find({ _id: { $in: chatIds } })
			.project<{ _id: ObjectId }>({ _id: 1 })
			.toArray()
			.catch(() => chatIds.map((_id) => ({ _id })));
		const stay = new Set(left.map((chat) => String(chat._id)));
		const kept = (row: AgentSessionRemoval) => stay.has(String(row.conversationId));
		// Nothing here may take the place of the error. A row that stays is dropped by the pass,
		// which finds its chat.
		const failed = (cleanup: unknown) =>
			logger.error({ err: cleanup }, "failed to clean up after a chat that was not deleted");
		await dropQueued(queued.filter(kept)).catch(failed);
		await releaseOwnedSessions(
			userId,
			chatIds.filter((id) => !stay.has(String(id)))
		).catch(failed);
		await runQueued(queued.filter((row) => !kept(row))).catch(failed);
		throw err;
	}
	// One of them may have stayed (a sub-chat kept as its own chat meanwhile): it keeps its
	// sessions. Unreadable, they are all taken as gone, and the pass still checks each row's chat.
	const stayed = await collections.conversations
		.find({ _id: { $in: chatIds } })
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray()
		.catch(() => []);
	const stay = new Set(stayed.map((chat) => String(chat._id)));
	const kept = (row: AgentSessionRemoval) => stay.has(String(row.conversationId));
	await dropQueued(queued.filter(kept)).catch((err) =>
		logger.error({ err }, "failed to drop the session deletions of a chat that stayed")
	);
	await releaseOwnedSessions(
		userId,
		chatIds.filter((id) => !stay.has(String(id)))
	).catch((err) => logger.error({ err }, "failed to give up the sessions of deleted chats"));
	await runQueued(queued.filter((row) => !kept(row)));
	return result;
}

/** The sessions of the user's paired computers that these chats own, written to the queue. */
export async function queueOwnedSessions(
	userId: ObjectId,
	chatIds: ObjectId[],
	beforeDeletingSessions?: () => void
): Promise<AgentSessionRemoval[]> {
	const owner = await ownerFilterValue(userId);
	const devices = await collections.codeDevices
		.find({
			userId: ownerMatch(await deviceOwnerKeys(userId)),
			status: "paired",
			"machine.mode": { $ne: "connectors" },
		})
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	if (!devices.length) return [];
	const owned = await collections.agentSessionChats
		.find({
			userId: owner,
			deviceId: { $in: devices.map((d) => String(d._id)) },
			startedIn: { $in: chatIds },
		})
		.toArray();
	if (!owned.length) return [];
	beforeDeletingSessions?.();
	const now = new Date();
	const stored = await writeOwnerKey(userId);
	const rows: AgentSessionRemoval[] = owned.map((row) => ({
		_id: new ObjectId(),
		userId: stored,
		deviceId: row.deviceId,
		sessionId: row.sessionId,
		title: row.title,
		conversationId: row.startedIn as ObjectId,
		queuedAt: now,
		attempts: 0,
		// Held back from the pass until the chat is gone.
		nextTryAt: new Date(now.getTime() + LEASE_MS),
	}));
	try {
		for (const row of rows) {
			const where = { userId: stored, deviceId: row.deviceId, sessionId: row.sessionId };
			await collections.agentSessionRemovals.deleteMany(where);
			await collections.agentSessionRemovals.insertOne(row);
		}
	} catch (err) {
		await dropQueued(rows).catch(() => undefined);
		throw err;
	}
	return rows;
}

async function dropQueued(rows: AgentSessionRemoval[]): Promise<void> {
	if (!rows.length) return;
	await collections.agentSessionRemovals.deleteMany({ _id: { $in: rows.map((r) => r._id) } });
}

/** The chats are gone: the rows are due. Does not wait for any computer. */
async function runQueued(rows: AgentSessionRemoval[]): Promise<void> {
	if (!rows.length) return;
	for (const row of rows) watch(row);
	try {
		await collections.agentSessionRemovals.updateMany(
			{ _id: { $in: rows.map((r) => r._id) } },
			{ $set: { nextTryAt: new Date() } }
		);
	} catch (err) {
		// The lease runs out by itself.
		logger.warn({ err: String(err) }, "failed to make queued session deletions due");
	}
	kickSessionRemovals();
}

const watched = new Set<string>();

/** A link that keeps a session out of what goes with a queued one. A link to the queued row's own
 * chat, which is gone, does not. */
function ownedElsewhere(link: string | null | undefined, conversationId?: ObjectId): boolean {
	return link !== undefined && link !== String(conversationId);
}

/** Hides the session from the event feed, and runs the queue when its computer connects. */
function watch({
	userId,
	deviceId,
	sessionId,
	conversationId,
}: Pick<AgentSessionRemoval, "userId" | "deviceId" | "sessionId" | "conversationId">) {
	agentFeedHide(deviceId, sessionId, true);
	// What it started is hidden with it, but for what has a link of its own.
	void sessionLinks(userId, deviceId)
		.then((links) => {
			const own = [...links].filter(([, link]) => ownedElsewhere(link, conversationId));
			agentFeedOwnLinks(deviceId, new Set(own.map(([key]) => key.slice(deviceId.length + 1))));
		})
		.catch((err) => logger.warn({ err: String(err) }, "failed to read a computer's session links"));
	if (watched.has(deviceId)) return;
	watched.add(deviceId);
	subscribeDeviceConnection(deviceId, (online) => {
		if (online) kickSessionRemovals();
	});
}

/** The session ids of a computer that wait to be deleted. */
export async function queuedSessions(deviceId: string): Promise<Set<string>> {
	const rows = await collections.agentSessionRemovals
		.find({ deviceId })
		.project<{ sessionId: string }>({ sessionId: 1 })
		.toArray();
	return new Set(rows.map((row) => row.sessionId));
}

/** The session ids that are not to be shown: those that wait to be deleted, those they started
 * and the subagents of both. `sessions` is everything the computer lists. */
export async function hiddenByQueue(deviceId: string, sessions: Session[]): Promise<Set<string>> {
	const rows = await collections.agentSessionRemovals.find({ deviceId }).toArray();
	if (!rows.length) return new Set();
	const links = await sessionLinks(rows[0].userId, deviceId);
	const hidden = new Set(rows.map((row) => row.sessionId));
	for (const row of rows) {
		for (const session of startedFrom(deviceId, row.sessionId, sessions, (key) =>
			ownedElsewhere(links.get(key), row.conversationId)
		)) {
			hidden.add(session.id);
		}
	}
	// A subagent may be listed before the one it is under.
	const parents = new Map(sessions.map((s) => [s.id, s.parentId]));
	for (const s of sessions) {
		const seen = new Set<string>();
		for (
			let at: string | null | undefined = s.parentId;
			at && !seen.has(at);
			at = parents.get(at)
		) {
			if (hidden.has(at)) {
				hidden.add(s.id);
				break;
			}
			seen.add(at);
		}
	}
	return hidden;
}

/**
 * A computer's list, or one folder's, without what `hiddenByQueue` names. For a folder's,
 * `everySession` reads the computer's whole list, asked only when something is queued: what started
 * a session may be in another folder.
 */
export async function withoutQueued(
	deviceId: string,
	sessions: Session[],
	everySession?: () => Promise<Session[]>
): Promise<Session[]> {
	if (!(await collections.agentSessionRemovals.findOne({ deviceId }))) return sessions;
	const hidden = await hiddenByQueue(deviceId, everySession ? await everySession() : sessions);
	return hidden.size ? sessions.filter((s) => !hidden.has(s.id)) : sessions;
}

/** goose gives a deleted session's id out again: a waiting delete is not the new one's. */
export async function forgetQueuedRemoval(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string
): Promise<void> {
	agentFeedHide(deviceId, sessionId, false);
	await collections.agentSessionRemovals.deleteMany({
		userId: await ownerFilterValue(userId),
		deviceId,
		sessionId,
	});
}

/** The computer was removed: nothing is left to delete there. */
export async function dropDeviceRemovals(deviceId: string): Promise<void> {
	await collections.agentSessionRemovals.deleteMany({ deviceId });
}

async function finish(row: AgentSessionRemoval): Promise<void> {
	await collections.agentSessionRemovals.deleteOne({ _id: row._id });
	agentFeedHide(row.deviceId, row.sessionId, false);
}

/** Whether a delete of this run was sent and lost with the link. It then counts as a try: a
 * delete that drops the link each time would otherwise run again at once, with no end. */
interface Sent {
	lost: boolean;
}

/** One delete, with the panel's calls and the audit row. Done or already gone both return. */
async function remove(
	row: AgentSessionRemoval,
	device: CodeDevice,
	link: MachineLink,
	sessionId: string,
	sent: Sent,
	backend: string | undefined
): Promise<void> {
	try {
		const outcome = await deleteCodeSession(link, device, sessionId, undefined, backend);
		await audit(row, sessionId, outcome === "gone" ? "already-gone" : "ok");
	} catch (err) {
		if (lostAfterSending(err)) sent.lost = true;
		await audit(row, sessionId, "failed");
		throw err;
	}
}

async function audit(row: AgentSessionRemoval, sessionId: string, outcome: string): Promise<void> {
	await recordCodeAuditRow(row.userId, {
		action: "agent.delete",
		deviceId: row.deviceId,
		sessionId,
		conversationId: row.conversationId.toString(),
		outcome,
	});
}

/** The user kept the session as its own, or another chat has it now. */
function takenBack(
	row: AgentSessionRemoval,
	links: Map<string, string | null | undefined>
): boolean {
	const link = links.get(sessionKey(row.deviceId, row.sessionId));
	return link === null || (link !== undefined && link !== row.conversationId.toString());
}

/** Whether the session now under the row's id was made after the delete was asked: goose gives a
 * deleted session's id out again, so it is another one. */
async function idGivenOutAgain(
	row: AgentSessionRemoval,
	device: CodeDevice,
	link: MachineLink,
	listing: Awaited<ReturnType<MachineLink["sessionList"]>>
): Promise<boolean> {
	let live = listing.sessions.find((s) => s.id === row.sessionId);
	const backends = device.backends ?? [];
	const mayReuse = !backends.length || backends.some((b) => !NEVER_REUSE.has(b.id));
	if (!live && mayReuse && (listingMayLack(listing, row.backend) || listing.fromMemory)) {
		const looked = await lookUpSession(link, row.sessionId, undefined, row.backend);
		if (looked.state === "unknown" || looked.state === "error") throw looked.err;
		if (looked.state === "there") live = looked.session;
	}
	return (
		!!live && !NEVER_REUSE.has(live.backend) && Date.parse(live.createdAt) > row.queuedAt.getTime()
	);
}

interface FailedChild {
	session: Session;
	err: unknown;
}

const isUnsupported = (err: unknown) => err instanceof OpError && err.code === "unsupported";

/** The request was sent and the link went before the answer (never for one that was not sent). */
const lostAfterSending = (err: unknown) => err instanceof OpError && err.details?.linkLost === true;

/** A session that was started by a deleted one and could not be deleted gets a row of its own.
 * One whose computer cannot delete is left as it is. */
async function queueFailed(
	row: AgentSessionRemoval,
	failed: FailedChild[],
	now: Date,
	/** Carried over, so that its row is given up with the one it comes from. */
	failingMs: number
) {
	for (const { session, err } of failed) {
		const key = sessionKey(row.deviceId, session.id);
		if (isUnsupported(err)) {
			logger.warn({ err: String(err), key }, "a started session is left on its computer");
			continue;
		}
		// A computer removed meanwhile has nothing left to delete.
		if (
			!(await collections.codeDevices.countDocuments(
				{ _id: new ObjectId(row.deviceId), status: "paired" },
				{ limit: 1 }
			))
		) {
			return;
		}
		logger.info({ err: String(err), key }, "delete of a started session will be retried");
		const where = { userId: row.userId, deviceId: row.deviceId, sessionId: session.id };
		const online = isMachineOnline(row.deviceId) || lostAfterSending(err);
		await collections.agentSessionRemovals.updateOne(
			where,
			{
				$setOnInsert: {
					_id: new ObjectId(),
					title: session.title,
					backend: session.backend,
					conversationId: row.conversationId,
					queuedAt: now,
					attempts: online ? 1 : 0,
					failingMs,
					...(online ? { lastFailedAt: now } : {}),
					nextTryAt: online ? new Date(now.getTime() + RETRY_FIRST_MS) : now,
				},
			},
			{ upsert: true }
		);
		watch({ ...where, conversationId: row.conversationId });
	}
}

/**
 * Deletes what the row's session started, then the session: every one is tried, and what decides
 * about the row is the session's own delete. "spared": another session has the id now.
 * "stopped": there is nothing to delete for this row any more.
 */
async function attempt(
	row: AgentSessionRemoval,
	device: CodeDevice,
	{ failingMs, lastTry, now, sent }: { failingMs: number; lastTry: boolean; now: Date; sent: Sent }
): Promise<"deleted" | "spared" | "stopped"> {
	const link = new MachineLink(row.deviceId);
	const listing = await link.sessionList();
	// What could not be listed may hold what it started, on any agent: every partial listing is
	// waited for, up to `HIDDEN_CHILD_WAIT_MS`. After that only the listing of its own agent matters,
	// and that of the agents of what it started is seen to have; any one, while its agent is not
	// known. The last try goes ahead anyway.
	const notWhole = () => new OpError("backend", "The computer could not list all its sessions.");
	const live = listing.sessions.find((s) => s.id === row.sessionId);
	// A session made under the id since is another one (`idGivenOutAgain`).
	if (live && !row.backend && Date.parse(live.createdAt) <= row.queuedAt.getTime()) {
		row.backend = live.backend;
		await collections.agentSessionRemovals.updateOne(
			{ _id: row._id },
			{ $set: { backend: live.backend } }
		);
	}
	const own = live?.backend ?? row.backend;
	const hidden = listing.complete === false && failingMs < HIDDEN_CHILD_WAIT_MS;
	if (!lastTry && (hidden || listingMayLack(listing, own))) throw notWhole();
	const links = await sessionLinks(row.userId, row.deviceId);
	if (takenBack(row, links)) return "stopped";
	if (await idGivenOutAgain(row, device, link, listing)) return "spared";
	const queued = await queuedSessions(row.deviceId);
	const children = startedFrom(
		row.deviceId,
		row.sessionId,
		listing.sessions,
		(key) =>
			ownedElsewhere(links.get(key), row.conversationId) ||
			queued.has(key.slice(row.deviceId.length + 1))
	);
	if (!lastTry && children.some((child) => listingMayLack(listing, child.backend))) {
		throw notWhole();
	}
	const failed: FailedChild[] = [];
	for (const session of children) {
		try {
			await remove(row, device, link, session.id, sent, session.backend);
		} catch (err) {
			failed.push({ session, err });
		}
	}
	let given = false;
	try {
		// The deletes above take a while: the row may be gone (the id given to a new session), or
		// the session kept.
		if (!(await collections.agentSessionRemovals.countDocuments({ _id: row._id }))) {
			return "stopped";
		}
		if (takenBack(row, await sessionLinks(row.userId, row.deviceId))) return "stopped";
		await remove(row, device, link, row.sessionId, sent, own);
		return "deleted";
	} catch (err) {
		// The row is given up, and what it started with it.
		given = (sent.lost || isMachineOnline(row.deviceId)) && (lastTry || isUnsupported(err));
		throw err;
	} finally {
		if (!given) {
			await queueFailed(row, failed, now, failingMs).catch((err) =>
				logger.error({ err, sessionId: row.sessionId }, "failed to queue started sessions")
			);
		}
	}
}

/** The session stays on the computer with no owner, so that it shows again. */
async function leaveStandalone(row: AgentSessionRemoval, only?: ObjectId): Promise<void> {
	await collections.agentSessionChats.updateMany(
		{
			userId: await ownerFilterValue(row.userId),
			deviceId: row.deviceId,
			sessionId: row.sessionId,
			detached: { $ne: true },
			...(only ? { startedIn: only } : {}),
		},
		{ $set: { startedIn: null, expiresAt: unownedExpiry() } }
	);
}

/** Puts a row back without counting the try: nothing was learnt from it. */
async function postpone(row: AgentSessionRemoval, at: Date): Promise<void> {
	await collections.agentSessionRemovals.updateOne(
		{ _id: row._id },
		{ $set: { nextTryAt: at }, $inc: { attempts: -1 } }
	);
}

async function runRow(row: AgentSessionRemoval, clock: () => Date): Promise<void> {
	const key = sessionKey(row.deviceId, row.sessionId);
	// Rows are written before the chat goes: a row whose chat is still there deletes nothing.
	let chatThere: number;
	try {
		chatThere = await collections.conversations.countDocuments(
			{ _id: row.conversationId },
			{ limit: 1 }
		);
	} catch (err) {
		logger.warn({ err: String(err), key }, "session delete put off: the chat could not be read");
		return postpone(row, new Date(clock().getTime() + RETRY_FIRST_MS));
	}
	if (chatThere) {
		logger.warn({ key }, "session delete dropped: its chat was not deleted");
		return finish(row);
	}
	const device = await collections.codeDevices.findOne({
		_id: new ObjectId(row.deviceId),
		userId: ownerMatch(await deviceOwnerKeys(row.userId)),
		status: "paired",
	});
	if (!device) {
		logger.info({ key }, "session delete dropped: its computer is gone");
		return finish(row);
	}
	// Time failing with the computer online: a gap longer than the wait asked for (it was off)
	// counts as that wait.
	const since = row.lastFailedAt ? clock().getTime() - row.lastFailedAt.getTime() : 0;
	const failingMs = (row.failingMs ?? 0) + Math.min(since, retryDelay(row.attempts - 1) + PASS_MS);
	const lastTry = failingMs >= GIVE_UP_AFTER_MS;
	let outcome: Awaited<ReturnType<typeof attempt>>;
	const sent: Sent = { lost: false };
	try {
		outcome = await attempt(row, device, { failingMs, lastTry, now: clock(), sent });
	} catch (err) {
		// Not a try: it went away, with no delete of ours in flight.
		if (!sent.lost && !isMachineOnline(row.deviceId)) return postpone(row, clock());
		if (isUnsupported(err) || lastTry) {
			await leaveStandalone(row);
			await finish(row);
			logger.warn(
				{ err: String(err), key, attempts: row.attempts },
				"a deleted chat's session could not be deleted; it is left on its computer"
			);
			return;
		}
		logger.info({ err: String(err), key }, "session delete will be retried");
		const now = clock();
		await collections.agentSessionRemovals.updateOne(
			{ _id: row._id },
			{
				$set: {
					failingMs,
					lastFailedAt: now,
					nextTryAt: new Date(now.getTime() + retryDelay(row.attempts)),
				},
			}
		);
		return;
	}
	if (outcome === "spared") {
		logger.info({ key }, "session delete dropped: another session has the id now");
		await leaveStandalone(row, row.conversationId);
		await audit(row, row.sessionId, "id-reused");
	}
	await finish(row);
}

/** Every due row of one computer, one at a time. */
async function runComputer(deviceId: string, clock: () => Date): Promise<void> {
	const tried: ObjectId[] = [];
	while (isMachineOnline(deviceId)) {
		const now = clock();
		const row = await claim(collections.agentSessionRemovals, FIELDS, {
			filter: { _id: { $nin: tried }, deviceId, nextTryAt: { $lte: now } },
			ttlMs: LEASE_MS,
			now,
			sort: { nextTryAt: 1 },
		});
		if (!row) return;
		tried.push(row._id);
		await runRow(row, clock).catch((err) =>
			logger.error({ err, sessionId: row.sessionId }, "session delete pass failed for a row")
		);
	}
}

/** One lane per computer, so that a slow one does not hold up the others. */
const lanes = new Map<string, { clock: () => Date; again: boolean; done: Promise<void> }>();

function runLane(deviceId: string, clock: () => Date): Promise<void> {
	const running = lanes.get(deviceId);
	if (running) {
		running.again = true;
		running.clock = clock;
		return running.done;
	}
	const lane = { clock, again: false, done: Promise.resolve() };
	lanes.set(deviceId, lane);
	lane.done = (async () => {
		do {
			lane.again = false;
			await runComputer(deviceId, lane.clock);
		} while (lane.again);
	})()
		.catch((err) => logger.error({ err, deviceId }, "[code] session removal pass failed"))
		.finally(() => {
			lanes.delete(deviceId);
		});
	return lane.done;
}

/** One pass: every due row of every connected computer. */
export async function runSessionRemovals(clock = () => new Date()): Promise<void> {
	const devices = await collections.agentSessionRemovals.distinct("deviceId");
	await Promise.all(devices.filter(isMachineOnline).map((id) => runLane(id, clock)));
}

/** Runs a pass now; a computer that is being worked on gets one more after it. */
export function kickSessionRemovals(): Promise<void> {
	return runSessionRemovals().catch((err) =>
		logger.error({ err }, "[code] session removal pass failed")
	);
}

let stop: (() => void) | undefined;

export function startSessionRemovals(): void {
	stop ??= every(PASS_MS, kickSessionRemovals, "[code] session removal pass failed");
	// What waited through a restart is hidden again, and runs when its computer connects.
	void collections.agentSessionRemovals
		.find({})
		.toArray()
		.then((rows) => rows.forEach(watch))
		.catch((err) => logger.warn({ err }, "failed to read the queued session deletions"));
}
