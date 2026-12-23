/**
 * What the event feed (`/api/v3/events`) knows of agent sessions: for each computer on the link,
 * the sessions that are not idle and the asks not yet answered. Ids and states only, in memory:
 * filled from the computer when it connects and kept by its events (the ones `push/watch.ts`
 * sees), so reading it never calls a computer, the gateway or the database. It is right only in
 * the process that holds the link, as everything about a link is.
 */
import type { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { ringAgents } from "#lib/server/bus/channels.ts";
import { isAskHeld, onAskReleased, reviewNoteFor } from "#lib/server/review/wording.ts";
import { OpError, type Envelope, type SessionStatus } from "#lib/types/machineProtocol.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";

/** Sessions and asks held for one user, over all their computers. More are not taken in. */
export const MAX_PER_OWNER = 1000;
/** Events kept while a computer is being asked. */
const MAX_LOG = 2000;
const MAX_REMOVED = 200;
const MAX_ID = 200;
const RETRY_MS = [5_000, 30_000, 120_000];

type Link = Pick<MachineLink, "sessionList" | "permissionsPending">;

interface Computer {
	owner: string;
	/** Tells one connection from the next. */
	connection: number;
	link: Link;
	/** By session: every one that is not idle, sub-agents included. */
	sessions: Map<string, { root: string; status: Exclude<SessionStatus, "idle"> }>;
	asks: Map<string, { id: string; sessionId: string; root: string }>;
	/** Root sessions that were deleted, as opposed to idle. */
	removed: Set<string>;
	/** While the computer is asked: what happened meanwhile, to be done again on its answer. */
	log: (() => void)[] | null;
	overflowed: boolean;
	asked: number;
	retry?: ReturnType<typeof setTimeout>;
}

const computers = new Map<string, Computer>();
let connections = 0;

const askKey = (sessionId: string, id: string) => `${sessionId} ${id}`;

function held(owner: string): number {
	let n = 0;
	for (const c of computers.values()) {
		if (c.owner === owner) n += c.sessions.size + c.asks.size;
	}
	return n;
}

/** Adds or replaces, unless that would take the owner over the limit. */
function put<V>(c: Computer, map: Map<string, V>, key: string, value: V) {
	if (key.length > 2 * MAX_ID + 1) return;
	if (!map.has(key) && held(c.owner) >= MAX_PER_OWNER) return;
	map.set(key, value);
}

function markRemoved(c: Computer, root: string) {
	if (c.removed.size >= MAX_REMOVED) c.removed.delete(c.removed.values().next().value as string);
	c.removed.add(root);
}

function setStatus(c: Computer, sessionId: string, root: string, status: SessionStatus) {
	const before = c.sessions.get(sessionId);
	// A sub-agent's error is its parent's to deal with: only a root's is a state to show.
	if (status === "idle" || (status === "error" && root !== sessionId)) {
		return c.sessions.delete(sessionId);
	}
	if (before?.status === status && before.root === root) return false;
	put(c, c.sessions, sessionId, { root, status });
	return true;
}

/** A change from the computer's events: made now, and again on the answer it is being asked for. */
function change(c: Computer, make: () => boolean) {
	if (c.log) {
		if (c.log.length < MAX_LOG) c.log.push(() => void make());
		else c.overflowed = true;
	}
	if (make()) ringAgents(c.owner);
}

export function agentFeedEvent(deviceId: string, envelope: Envelope): void {
	const { event, sessionId } = envelope;
	const c = computers.get(deviceId);
	if (!c) return;
	const root = envelope.rootSessionId ?? sessionId;
	switch (event.kind) {
		case "status":
			return change(c, () => setStatus(c, sessionId, root, event.status));
		case "permission.asked":
		case "question.asked": {
			const { id } = event.request;
			return change(c, () => {
				put(c, c.asks, askKey(sessionId, id), { id, sessionId, root });
				return true;
			});
		}
		case "permission.replied":
		case "question.resolved":
			return change(c, () => c.asks.delete(askKey(sessionId, event.requestId)));
		default:
			return;
	}
}

/** A session was deleted: it and what hangs under it leave. */
export function agentFeedForget(deviceId: string, sessionId: string): void {
	const c = computers.get(deviceId);
	if (!c) return;
	change(c, () => {
		let left = false;
		for (const [id, session] of c.sessions) {
			if (id === sessionId || session.root === sessionId) left = c.sessions.delete(id);
		}
		for (const [key, ask] of c.asks) {
			if (ask.sessionId === sessionId || ask.root === sessionId) left = c.asks.delete(key);
		}
		markRemoved(c, sessionId);
		return left;
	});
}

async function ask(deviceId: string, c: Computer, attempt: number): Promise<void> {
	const asked = ++c.asked;
	clearTimeout(c.retry);
	c.log = [];
	c.overflowed = false;
	const [list, pending] = await Promise.allSettled([
		c.link.sessionList(),
		c.link.permissionsPending(),
	]);
	// The connection is gone, or a newer question is out.
	if (computers.get(deviceId) !== c || c.asked !== asked) return;
	const log = c.log ?? [];
	c.log = null;
	if (list.status === "fulfilled") {
		const { sessions, complete } = list.value;
		if (complete !== false) {
			const there = new Set(sessions.map((s) => s.id));
			for (const [id, { root }] of c.sessions) {
				if (!there.has(root)) markRemoved(c, root);
				c.sessions.delete(id);
			}
		}
		for (const s of sessions) setStatus(c, s.id, s.rootId || s.id, s.status);
	}
	if (pending.status === "fulfilled") {
		c.asks.clear();
		const { permissions = [], questions = [] } = pending.value;
		for (const row of [...permissions, ...questions]) {
			const { sessionId } = row;
			const id = row.request.id;
			put(c, c.asks, askKey(sessionId, id), { id, sessionId, root: row.rootId || sessionId });
		}
	}
	for (const again of log) again();
	ringAgents(c.owner);

	const failed = [list, pending].flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
	// A galopin too old for one of the two will say so every time.
	const again =
		c.overflowed || failed.some((e) => !(e instanceof OpError && e.code === "unsupported"));
	if (!again) return;
	logger.debug({ deviceId, failed: failed.map(String) }, "agent feed: will ask the computer again");
	const wait = RETRY_MS[attempt];
	if (wait === undefined) return;
	c.retry = setTimeout(() => void ask(deviceId, c, attempt + 1), wait);
	c.retry.unref?.();
}

/** A confirmed computer that runs agents is on the link: ask it what is going on. Never waited for. */
export function openAgentFeed(deviceId: string, owner: ObjectId | string, link: Link): void {
	closeAgentFeed(deviceId);
	const c: Computer = {
		owner: owner.toString(),
		connection: ++connections,
		link,
		sessions: new Map(),
		asks: new Map(),
		removed: new Set(),
		log: null,
		overflowed: false,
		asked: 0,
	};
	computers.set(deviceId, c);
	void ask(deviceId, c, 0).catch((err) => logger.warn({ err, deviceId }, "agent feed: failed"));
}

/** Ask a computer again, after something that removes sessions without an event. */
export function refreshAgentFeed(deviceId: string): void {
	const c = computers.get(deviceId);
	if (c) void ask(deviceId, c, 0).catch((err) => logger.warn({ err, deviceId }, "agent feed"));
}

/** The link dropped, for whatever reason: nothing of this computer is current any more. */
export function closeAgentFeed(deviceId: string): void {
	const c = computers.get(deviceId);
	if (!c) return;
	clearTimeout(c.retry);
	computers.delete(deviceId);
	ringAgents(c.owner);
}

onAskReleased((requestId) => {
	for (const c of computers.values()) {
		if ([...c.asks.values()].some((a) => a.id === requestId)) ringAgents(c.owner);
	}
});

/** An ask the reviewer is deciding, or has allowed, is not the user's (as in the approvals list). */
const theirs = (id: string) => !isAskHeld(id) && !reviewNoteFor(id)?.allowed;

export interface FeedAsk {
	id: string;
	computerId: string;
	agentId: string;
}

export interface FeedAgent {
	computerId: string;
	/** The root session. */
	agentId: string;
	state: "running" | "waiting_approval" | "error";
	connection: number;
}

/** What is going on on the computers of one user, under any of their owner keys. */
export function agentFeedOf(owners: string[]) {
	const agents = new Map<string, FeedAgent>();
	const asks = new Map<string, FeedAsk>();
	for (const [computerId, c] of computers) {
		if (!owners.includes(c.owner)) continue;
		const roots = new Map<string, FeedAgent["state"]>();
		for (const [id, { root, status }] of c.sessions) {
			if (status !== "error") roots.set(root, "running");
			else if (!roots.has(id)) roots.set(id, "error");
		}
		for (const { id, sessionId, root } of c.asks.values()) {
			if (!theirs(id)) continue;
			roots.set(root, "waiting_approval");
			asks.set(`${computerId} ${sessionId} ${id}`, { id, computerId, agentId: sessionId });
		}
		for (const [agentId, state] of roots) {
			agents.set(`${computerId} ${agentId}`, {
				computerId,
				agentId,
				state,
				connection: c.connection,
			});
		}
	}
	return { agents, asks };
}

/** What a session that is no longer listed became: idle, or out of the feed. */
export function agentFeedLeft({ computerId, agentId, connection }: FeedAgent): "idle" | "gone" {
	const c = computers.get(computerId);
	return !c || c.connection !== connection || c.removed.has(agentId) ? "gone" : "idle";
}
