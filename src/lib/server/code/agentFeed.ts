/**
 * What the event feed (`/api/v3/events`) knows of agent sessions: for each computer on the link,
 * the sessions that are not idle and the asks not yet answered. In memory, with titles only to
 * tell that one changed (no title leaves this module):
 * filled from the computer when it connects and kept by its events (the ones `push/watch.ts`
 * sees), so reading it never calls a computer, the gateway or the database. It is right only in
 * the process that holds the link, as everything about a link is.
 */
import type { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { ringAgents } from "#lib/server/bus/channels.ts";
import { isAskHeld, onAskReleased, reviewNoteFor } from "#lib/server/review/wording.ts";
import {
	OpError,
	type Envelope,
	type Session as ListedSession,
	type SessionStatus,
} from "#lib/types/machineProtocol.ts";
import type { MachineLink } from "#lib/server/code/machines.ts";

/** Sessions and asks held for one user, over all their computers. More are not taken in. */
export const MAX_PER_OWNER = 1000;
/** Changes kept while a computer is being asked. */
const MAX_LOG = 2000;
const MAX_REMOVED = 200;
/** Titles remembered for one computer, the least lately heard of going first. */
export const MAX_TITLES = 1000;
const MAX_TITLE = 200;
const MAX_ID = 200;
/** After a server restart every computer connects at once: this many are asked at a time. */
export const MAX_ASKING = 8;
/** Those that had to wait start at a random moment within this. */
const SPREAD_MS = 1_000;
/** A question that failed is asked again after these, the last one for as long as it fails. */
const RETRY_MS = [5_000, 30_000, 120_000];
/** A computer drops events when its buffer is full, so what is held is asked for again. */
export const REFRESH_MS = 180_000;
const JITTER = 0.2;
/** The least time between two askings that a removed session's events cause. */
export const DOUBT_GAP_MS = 5_000;

type Link = Pick<MachineLink, "sessionList" | "permissionsPending">;
type Question = "sessions" | "asks";
const QUESTIONS: Question[] = ["sessions", "asks"];

interface Session {
	root: string;
	status: Exclude<SessionStatus, "idle">;
	/** An error was reported since it last started: it shows as `error` once it stops. */
	failed: boolean;
	workspaceId?: string;
}

interface Ask {
	id: string;
	sessionId: string;
	root: string;
	workspaceId?: string;
}

/** A change from an event or from a delete: only what it needs, as it is kept while asking. */
type Change =
	| { type: "status"; sessionId: string; root: string; status: SessionStatus }
	| { type: "commands"; sessionId: string; root: string; running: number }
	| { type: "failed"; sessionId: string }
	| { type: "asked"; id: string; sessionId: string; root: string }
	| { type: "answered"; id: string; sessionId: string }
	| { type: "forget"; sessionId: string };

interface Computer {
	deviceId: string;
	owner: string;
	/** Tells one connection from the next. */
	connection: number;
	link: Link;
	/** By session: every one that is not idle, sub-agents included. */
	sessions: Map<string, Session>;
	/** By session: the root of each one with background commands it waits for. */
	commands: Map<string, string>;
	asks: Map<string, Ask>;
	/** Root sessions that were deleted or left with their folder, as opposed to idle. */
	removed: Set<string>;
	/** By session: those the computer's next list decides about, with their root and since when.
	 * `back` marks one that was removed and has been heard of again. */
	unsure: Map<string, { root: string; at: number; back: boolean }>;
	/** By session, to tell a new or renamed one from one heard of again. */
	titles: Map<string, { title: string; root: string; workspaceId?: string }>;
	/** Root sessions to announce whether or not their state differs, each with when. */
	touched: Map<string, number>;
	/** While the computer is asked: what happened meanwhile, to be done again on its answer. */
	log: Change[] | null;
	overflowed: boolean;
	/** To be asked as soon as there is room. */
	wants: Set<Question>;
	/** Failed the last time. */
	failed: Set<Question>;
	/** A galopin too old for a question says so every time: it is not asked twice. */
	unsupported: Set<Question>;
	answeredAt: Record<Question, number>;
	attempt: number;
	/** Gives back its place among those being asked. Set while it has one. */
	release?: () => void;
	timer?: ReturnType<typeof setTimeout>;
	/** When it was last asked because a removed session was heard of, and the next time, if waiting. */
	doubtedAt: number;
	doubtTimer?: ReturnType<typeof setTimeout>;
}

/** Another holder of state that a computer's session list settles (`push/watch.ts`). */
interface ListFollower {
	/** Keeps the computer asked again while it holds something. */
	holds(deviceId: string): boolean;
	/** A list is about to be asked: a whole answer goes to what this returns. */
	asking(deviceId: string): (list: { sessions: ListedSession[]; fromMemory?: boolean }) => void;
	/** A session was deleted: nothing of it is waited for or told. */
	forgot(deviceId: string, sessionId: string): void;
}

let follower: ListFollower | undefined;

export function followSessionLists(by: ListFollower): void {
	follower = by;
}

/** Whether the computer is on the link, so that what it last said still holds. */
export const agentFeedOnline = (deviceId: string): boolean => computers.has(deviceId);

const computers = new Map<string, Computer>();
const queue = new Set<Computer>();
/** Owners already told that something of theirs was left out. */
const full = new Set<string>();
let asking = 0;
let connections = 0;
let touches = 0;

const askKey = (sessionId: string, id: string) => `${sessionId} ${id}`;
const fits = (...ids: string[]) => ids.every((id) => id.length <= MAX_ID);
const jittered = (ms: number) => ms * (1 + JITTER * (2 * Math.random() - 1));

function held(owner: string): number {
	let n = 0;
	for (const c of computers.values()) {
		if (c.owner === owner) n += c.sessions.size + c.commands.size + c.asks.size;
	}
	return n;
}

/** Makes room for an ask, which matters more than the record of a turn that already failed. */
function evictFinished(owner: string): boolean {
	for (const c of computers.values()) {
		if (c.owner !== owner) continue;
		for (const [id, { status }] of c.sessions) {
			if (status === "error") return c.sessions.delete(id);
		}
	}
	return false;
}

/** Adds or replaces, unless that would take the owner over the limit. */
function put<V>(c: Computer, map: Map<string, V>, key: string, value: V): boolean {
	if (!map.has(key) && held(c.owner) >= MAX_PER_OWNER) {
		if (!full.has(c.owner)) {
			full.add(c.owner);
			logger.warn({ deviceId: c.deviceId }, "agent feed: a user is at the limit, leaving out");
		}
		if ((map as unknown) !== c.asks || !evictFinished(c.owner)) return false;
	}
	map.set(key, value);
	return true;
}

function markRemoved(c: Computer, root: string) {
	if (c.removed.size >= MAX_REMOVED) c.removed.delete(c.removed.values().next().value as string);
	c.removed.add(root);
}

/** Keeps a session's title. True when the session is new or its title differs. */
function noteTitle(
	c: Computer,
	sessionId: string,
	root: string,
	title: string,
	workspaceId?: string
): boolean {
	const kept = title.slice(0, MAX_TITLE);
	const before = c.titles.get(sessionId);
	c.titles.delete(sessionId);
	if (c.titles.size >= MAX_TITLES) c.titles.delete(c.titles.keys().next().value as string);
	c.titles.set(sessionId, {
		title: kept,
		root,
		workspaceId: workspaceId ?? before?.workspaceId,
	});
	return before?.title !== kept;
}

/** Something of a root session changed that its state does not tell: the feed says it again. */
function touch(c: Computer, root: string) {
	c.touched.delete(root);
	if (c.touched.size >= MAX_REMOVED) c.touched.delete(c.touched.keys().next().value as string);
	c.touched.set(root, ++touches);
}

function announce(c: Computer, root: string) {
	touch(c, root);
	ringAgents(c.owner);
}

/** The answer to a list asked from now on says whether this session is there. */
function doubt(c: Computer, sessionId: string, root: string, back: boolean) {
	c.unsure.delete(sessionId);
	c.unsure.set(sessionId, { root, at: ++touches, back });
}

/** Settles what was in doubt when a list was asked. One it does not name is gone only if the
 * list is whole. */
function settle(c: Computer, there: Map<string, string>, whole: boolean, asOf: number) {
	for (const [id, { root, at, back }] of c.unsure) {
		if (at > asOf) continue;
		const workspaceId = there.get(id);
		if (workspaceId !== undefined) {
			c.unsure.delete(id);
			const known = c.titles.get(id);
			if (known) known.workspaceId = workspaceId;
			if (back) announce(c, root);
		} else if (whole) {
			c.unsure.delete(id);
			if (back) continue;
			c.titles.delete(id);
			removeWhere(c, (sessionId) => sessionId === id);
			if (there.has(root)) continue;
			markRemoved(c, root);
			touch(c, root);
		}
	}
}

/** A session was created or renamed: by the computer's event, or by a change made here, since not
 * every engine sends one for that. */
export function agentFeedSession(
	deviceId: string,
	session: { id: string; title: string; rootId?: string; workspaceId?: string },
	eventRoot?: string
): void {
	const c = computers.get(deviceId);
	// An older galopin answers a rename with a blank session.
	if (!c || !session.id) return;
	// An old galopin's rename answer names no root: the one already known holds.
	const root = eventRoot || session.rootId || c.titles.get(session.id)?.root || session.id;
	if (!fits(session.id, root)) return;
	// Removed, and heard of again: its folder was added back, or this is the late answer to a
	// create or rename of a deleted session. Only the computer can tell which.
	if (c.removed.has(session.id)) {
		doubt(c, session.id, root, true);
		return askInDoubt(c);
	}
	if (noteTitle(c, session.id, root, session.title, session.workspaceId)) announce(c, root);
}

function setStatus(
	c: Computer,
	sessionId: string,
	root: string,
	status: SessionStatus,
	/** Set for what the computer answered, which says less than an event does. */
	fill?: { workspaceId: string }
): boolean {
	if (!fits(sessionId, root)) return false;
	// It is at work, so it was not deleted.
	if (status !== "idle") c.removed.delete(root);
	const before = c.sessions.get(sessionId);
	// A failure is remembered until the next start. An answer that says `busy` of a turn already
	// known to be running is not one.
	const restarted = status === "busy" && (!fill || before?.status === "error");
	const failed = status === "error" || (!restarted && (before?.failed ?? false));
	const next = status === "idle" && failed ? "error" : status;
	// A sub-agent's error is its parent's to deal with: only a root's is a state to show.
	if (next === "idle" || (next === "error" && root !== sessionId)) {
		return c.sessions.delete(sessionId);
	}
	const workspaceId = fill?.workspaceId ?? before?.workspaceId;
	const changed = before?.status !== next || before.root !== root;
	return put(c, c.sessions, sessionId, { root, status: next, failed, workspaceId }) && changed;
}

function putAsk(c: Computer, ask: Ask): boolean {
	if (!fits(ask.id, ask.sessionId, ask.root)) return false;
	return put(c, c.asks, askKey(ask.sessionId, ask.id), ask);
}

function removeWhere(c: Computer, gone: (sessionId: string, row: Session | Ask) => boolean) {
	const roots = new Set<string>();
	for (const [id, session] of c.sessions) {
		if (gone(id, session)) roots.add(session.root) && c.sessions.delete(id);
	}
	for (const [key, ask] of c.asks) {
		if (gone(ask.sessionId, ask)) roots.add(ask.root) && c.asks.delete(key);
	}
	for (const [id, root] of c.commands) {
		if (gone(id, { root } as Session)) roots.add(root) && c.commands.delete(id);
	}
	return roots;
}

/** Makes one change. True when what is shown may differ. */
function apply(c: Computer, change: Change): boolean {
	switch (change.type) {
		case "status":
			return setStatus(c, change.sessionId, change.root, change.status);
		case "commands": {
			const { sessionId, root, running } = change;
			if (!running) {
				if (!c.commands.delete(sessionId) && c.removed.has(sessionId)) return false;
			} else {
				c.removed.delete(root);
				if (!put(c, c.commands, sessionId, root)) return false;
			}
			// Said again even when the state is the same: what runs under it changed.
			touch(c, root);
			return true;
		}
		case "failed": {
			const { sessionId } = change;
			// The last words of a deleted session.
			if (c.removed.has(sessionId)) return false;
			const before = c.sessions.get(sessionId);
			// Its state changes when it stops.
			if (before) before.failed = true;
			return !before && setStatus(c, sessionId, sessionId, "error");
		}
		case "asked": {
			const { id, sessionId, root } = change;
			c.removed.delete(root);
			return putAsk(c, { id, sessionId, root });
		}
		case "answered":
			return c.asks.delete(askKey(change.sessionId, change.id));
		case "forget": {
			const { sessionId } = change;
			const roots = removeWhere(c, (id, row) => id === sessionId || row.root === sessionId);
			markRemoved(c, sessionId);
			return roots.size > 0;
		}
	}
}

/** A change from the computer's events: made now, and again on the answer it is being asked for. */
function change(c: Computer, made: Change) {
	if (c.log) {
		if (c.log.length < MAX_LOG) c.log.push(made);
		else c.overflowed = true;
	}
	if (apply(c, made)) ringAgents(c.owner);
	schedule(c);
}

export function agentFeedEvent(deviceId: string, envelope: Envelope): void {
	const { event, sessionId } = envelope;
	const c = computers.get(deviceId);
	if (!c) return;
	const root = envelope.rootSessionId ?? sessionId;
	if (!fits(sessionId, root)) return;
	switch (event.kind) {
		case "session":
			return agentFeedSession(deviceId, event.session, envelope.rootSessionId ?? undefined);
		case "status":
			return change(c, { type: "status", sessionId, root, status: event.status });
		case "background":
			return change(c, { type: "commands", sessionId, root, running: event.running });
		case "error":
			// galopin's engines report a failed turn as this, then `idle`.
			if (root !== sessionId) return;
			return change(c, { type: "failed", sessionId });
		case "permission.asked":
		case "question.asked": {
			const { id } = event.request;
			if (!fits(id)) return;
			return change(c, { type: "asked", id, sessionId, root });
		}
		case "permission.replied":
		case "question.resolved":
			return change(c, { type: "answered", id: event.requestId, sessionId });
		default:
			return;
	}
}

/** A session was deleted: it and what hangs under it leave. */
export function agentFeedForget(deviceId: string, sessionId: string): void {
	// Even with the link gone meanwhile.
	follower?.forgot(deviceId, sessionId);
	const c = computers.get(deviceId);
	if (!c) return;
	const root = c.titles.get(sessionId)?.root ?? sessionId;
	for (const [id, known] of c.titles) {
		if (id === sessionId || known.root === sessionId) c.titles.delete(id);
	}
	for (const [id, doubted] of c.unsure) {
		if (id === sessionId || doubted.root === sessionId) c.unsure.delete(id);
	}
	change(c, { type: "forget", sessionId });
	if (fits(root)) announce(c, root);
}

/**
 * A folder was archived: its sessions leave, and the computer sends no event for that. One can be
 * under a second folder too (a computer may have a path twice), so none is said to be gone until
 * the computer's next list lacks it. Until such a list arrives they stay as they were.
 */
export function agentFeedForgetWorkspace(deviceId: string, workspaceId: string): void {
	const c = computers.get(deviceId);
	if (!c) return;
	const leaving = new Map<string, string>();
	const roots = new Set<string>();
	// Idle sessions are known only by their titles.
	for (const [id, known] of c.titles) {
		if (known.workspaceId !== workspaceId) continue;
		leaving.set(id, known.root);
		if (known.root === id) roots.add(id);
	}
	// Those with a state to take back last: the bounds keep the latest.
	for (const [id, row] of [
		...c.sessions,
		...[...c.asks.values()].map((ask) => [ask.sessionId, ask] as const),
	]) {
		if (row.workspaceId !== workspaceId) continue;
		leaving.delete(id);
		leaving.set(id, row.root);
		roots.delete(row.root);
		roots.add(row.root);
	}
	for (const [id, root] of leaving) doubt(c, id, root, false);
	// Said again at once, so that whoever shows the folder reads it again.
	for (const root of roots) touch(c, root);
	if (roots.size) ringAgents(c.owner);
	// Also for the sessions whose folder is not known here, known only from their events.
	request(c, QUESTIONS);
}

/** A folder was added: its sessions, some perhaps removed with it before, are asked for. */
export function agentFeedNewWorkspace(deviceId: string): void {
	const c = computers.get(deviceId);
	if (c) request(c, ["sessions"]);
}

/** Asks for the sessions now, or once the gap since the last such asking is over. */
function askInDoubt(c: Computer) {
	if (c.doubtTimer) return;
	const ask = () => {
		c.doubtTimer = undefined;
		c.doubtedAt = Date.now();
		request(c, ["sessions"]);
	};
	const wait = c.doubtedAt + DOUBT_GAP_MS - Date.now();
	if (wait <= 0) return ask();
	c.doubtTimer = setTimeout(ask, wait);
	c.doubtTimer.unref?.();
}

/** Asks again later: what failed, else everything while there is anything to be wrong about. */
function schedule(c: Computer) {
	if (c.timer || c.release || queue.has(c)) return;
	const holds = () =>
		c.sessions.size + c.commands.size + c.asks.size > 0 || (follower?.holds(c.deviceId) ?? false);
	if (!c.failed.size && !holds()) return;
	const wait = c.failed.size ? RETRY_MS[Math.min(c.attempt, RETRY_MS.length) - 1] : REFRESH_MS;
	c.timer = setTimeout(() => {
		c.timer = undefined;
		const due = QUESTIONS.filter(
			(q) =>
				c.failed.has(q) || (holds() && Date.now() - c.answeredAt[q] >= REFRESH_MS * (1 - JITTER))
		);
		request(c, due);
		schedule(c);
	}, jittered(wait));
	c.timer.unref?.();
}

function request(c: Computer, questions: Question[]) {
	// What failed goes along: its own retry is put off by this one.
	for (const q of [...questions, ...c.failed]) if (!c.unsupported.has(q)) c.wants.add(q);
	// One already being asked is asked again when it has answered.
	if (!c.wants.size || c.release) return;
	clearTimeout(c.timer);
	c.timer = undefined;
	queue.add(c);
	pump(false);
}

function pump(waited: boolean) {
	for (const c of queue) {
		if (asking >= MAX_ASKING) return;
		queue.delete(c);
		asking++;
		c.release = () => {
			c.release = undefined;
			asking--;
			pump(true);
		};
		const start = () => {
			c.timer = undefined;
			void ask(c).catch((err) => {
				logger.warn({ err, deviceId: c.deviceId }, "agent feed: failed");
				c.log = null;
				// What was wanted is forgotten by now: both again, later.
				for (const q of QUESTIONS) if (!c.unsupported.has(q)) c.failed.add(q);
				c.attempt++;
				c.release?.();
				if (computers.get(c.deviceId) === c) schedule(c);
			});
		};
		if (waited) c.timer = setTimeout(start, Math.random() * SPREAD_MS);
		else start();
	}
}

async function ask(c: Computer): Promise<void> {
	const wanted = new Set(c.wants);
	c.wants.clear();
	c.log = [];
	c.overflowed = false;
	const asOf = touches;
	const follow = wanted.has("sessions") ? follower?.asking(c.deviceId) : undefined;
	const [list, pending] = await Promise.allSettled([
		wanted.has("sessions") ? c.link.sessionList() : undefined,
		wanted.has("asks") ? c.link.permissionsPending() : undefined,
	]);
	// The connection is gone.
	if (computers.get(c.deviceId) !== c) return;
	const log = c.log ?? [];
	c.log = null;
	for (const q of wanted) c.failed.delete(q);
	const rejected = (q: Question, reason: unknown) => {
		if (reason instanceof OpError && reason.code === "unsupported") c.unsupported.add(q);
		else c.failed.add(q);
		logger.debug({ deviceId: c.deviceId, q, reason: String(reason) }, "agent feed: not answered");
	};

	if (list.status === "rejected") rejected("sessions", list.reason);
	else if (list.value) {
		const { sessions, complete } = list.value;
		const there = new Map(sessions.map((s) => [s.id, s.workspaceId]));
		settle(c, there, complete !== false, asOf);
		if (complete === false) c.failed.add("sessions");
		else {
			c.answeredAt.sessions = Date.now();
			follow?.(list.value);
			for (const [id, { root }] of c.sessions) {
				if (there.has(id)) continue;
				if (!there.has(root)) markRemoved(c, root);
				c.sessions.delete(id);
			}
			for (const id of c.commands.keys()) if (!there.has(id)) c.commands.delete(id);
		}
		for (const s of sessions) {
			c.removed.delete(s.id);
			// What an event said meanwhile is newer than the list.
			if (!c.titles.has(s.id)) {
				noteTitle(c, s.id, s.rootId || s.id, s.title ?? "", s.workspaceId);
			}
			const root = s.rootId || s.id;
			if (s.background?.running) put(c, c.commands, s.id, root);
			else c.commands.delete(s.id);
			// A failure first heard of here may be long past: it is not news.
			if (s.status === "error" && !c.sessions.has(s.id)) continue;
			setStatus(c, s.id, s.rootId || s.id, s.status, { workspaceId: s.workspaceId });
		}
	}
	if (pending.status === "rejected") rejected("asks", pending.reason);
	else if (pending.value) {
		c.answeredAt.asks = Date.now();
		c.asks.clear();
		const { permissions = [], questions = [] } = pending.value;
		for (const row of [...permissions, ...questions]) {
			const { sessionId, workspaceId } = row;
			const root = row.rootId || sessionId;
			if (c.removed.has(root) || c.removed.has(sessionId)) continue;
			putAsk(c, { id: row.request.id, sessionId, root, workspaceId });
		}
	}
	for (const made of log) apply(c, made);
	ringAgents(c.owner);

	// Changes were lost while asking: both again.
	if (c.overflowed) for (const q of wanted) c.failed.add(q);
	c.attempt = c.failed.size ? c.attempt + 1 : 0;
	c.release?.();
	if (c.wants.size) request(c, []);
	else schedule(c);
}

/** A confirmed computer that runs agents is on the link: ask it what is going on. Never waited for. */
export function openAgentFeed(deviceId: string, owner: ObjectId | string, link: Link): void {
	closeAgentFeed(deviceId);
	const c: Computer = {
		deviceId,
		owner: owner.toString(),
		connection: ++connections,
		link,
		sessions: new Map(),
		commands: new Map(),
		asks: new Map(),
		removed: new Set(),
		unsure: new Map(),
		titles: new Map(),
		touched: new Map(),
		log: null,
		overflowed: false,
		wants: new Set(),
		failed: new Set(),
		unsupported: new Set(),
		answeredAt: { sessions: 0, asks: 0 },
		attempt: 0,
		doubtedAt: 0,
	};
	computers.set(deviceId, c);
	request(c, QUESTIONS);
}

/** The link dropped, for whatever reason: nothing of this computer is current any more. */
export function closeAgentFeed(deviceId: string): void {
	const c = computers.get(deviceId);
	if (!c) return;
	clearTimeout(c.timer);
	clearTimeout(c.doubtTimer);
	computers.delete(deviceId);
	queue.delete(c);
	c.release?.();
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

/** The state of each root session of a computer that has one to show. */
function statesOf(c: Computer): Map<string, FeedAgent["state"]> {
	const roots = new Map<string, FeedAgent["state"]>();
	for (const [id, { root, status }] of c.sessions) {
		if (status !== "error") roots.set(root, "running");
		else if (!roots.has(id)) roots.set(id, "error");
	}
	for (const root of c.commands.values()) roots.set(root, "running");
	for (const { id, root } of c.asks.values()) {
		if (theirs(id)) roots.set(root, "waiting_approval");
	}
	return roots;
}

/** The root sessions of a computer that have something to show, as the feed has them. */
export function agentFeedStates(deviceId: string): ReadonlyMap<string, FeedAgent["state"]> {
	const c = computers.get(deviceId);
	return c ? statesOf(c) : new Map();
}

/** What is going on on the computers of one user, under any of their owner keys. */
export function agentFeedOf(owners: string[]) {
	const agents = new Map<string, FeedAgent>();
	const asks = new Map<string, FeedAsk>();
	const touched = new Map<
		string,
		{ computerId: string; agentId: string; connection: number; at: number }
	>();
	for (const [computerId, c] of computers) {
		if (!owners.includes(c.owner)) continue;
		for (const { id, sessionId } of c.asks.values()) {
			if (!theirs(id)) continue;
			asks.set(`${computerId} ${sessionId} ${id}`, { id, computerId, agentId: sessionId });
		}
		for (const [agentId, state] of statesOf(c)) {
			agents.set(`${computerId} ${agentId}`, {
				computerId,
				agentId,
				state,
				connection: c.connection,
			});
		}
		for (const [agentId, at] of c.touched) {
			const { connection } = c;
			touched.set(`${computerId} ${agentId}`, { computerId, agentId, connection, at });
		}
	}
	return { agents, asks, touched };
}

/** What a session that is no longer listed became: idle, or out of the feed. */
export function agentFeedLeft({
	computerId,
	agentId,
	connection,
}: Omit<FeedAgent, "state">): "idle" | "gone" {
	const c = computers.get(computerId);
	return !c || c.connection !== connection || c.removed.has(agentId) ? "gone" : "idle";
}
