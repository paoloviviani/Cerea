/**
 * The reviewer's context for a permission ask from an agent session on a user's computer
 * (ADR 0156, "Agent sessions on users' computers"). The pure parts are `context.ts` and `frame.ts`;
 * this module reads what they need and keeps to a time budget:
 *
 * - the newest messages of the session, with `session.sync` and a limit, and the prompts waiting for
 *   the running turn (`snapshot.queued`);
 * - EVERY user message of the session, by paging back with `session.history` on a machine that has
 *   `historyPaging`, else from the whole snapshot; kept per user and session in an LRU in memory,
 *   with the newest message they cover, so a later review only pages back to that message (a
 *   reverted session no longer holds it and is read again from scratch). Paging stops at the
 *   review's deadline, runs once at a time per session, and a read that did not finish leaves its
 *   cursor, so the next review resumes where it stopped;
 * - which sender wrote each user message, from Cerea's own records (`code/messageOrigins.ts`);
 * - for a session the chat started or prompted, the words the user typed in that conversation.
 *
 * Only a message whose `clientMessageId` is recorded as `typed`, or `schedule`, is the user's, and
 * `command` when the message also carries the machine's command marker (then `/name arguments`
 * counts, never the expanded template). A message sent by another session (`sentBy`), one with no
 * recorded id, a second message with an id already seen (only the oldest counts) are never part 1.
 * Prompts a model wrote go to part 2 with their writer. Tool outputs are read for part 4 only,
 * capped as the chat's are.
 *
 * An ask from a sub-agent: part 1 comes from the ROOT session (the user talks to it), parts 2 and 4
 * from the child's own window, and the child's first message (written by the
 * delegating agent) is shown in part 2 as a model's prompt.
 *
 * Whatever cannot be built in time is left out; the frame says so. `requestsKnown` is true only when
 * the user's words are all there, complete: whenever something they wrote may be missing it is false,
 * and the stricter default policy is sent. A build that gets nothing at all returns `undefined`, and
 * the review is then exactly the one that was sent before ADR 0156.
 */
import type { ObjectId } from "mongodb";
import type { ReviewContext } from "#lib/types/ChatToolReview.ts";
import type {
	HistoryPage,
	Message as WireMessage,
	Part,
	PermissionRequest,
	SyncResult,
} from "#lib/types/machineProtocol.ts";
import {
	buildReviewContext,
	markUnread,
	type ModelPromptInput,
	type PriorCall,
	type UserMessageInput,
} from "./context";
import { capResult } from "./runHistory";

/** Everything the build may take, from the first request to the last read of the database. */
export const CONTEXT_BUDGET_MS = 3000;
/** Messages asked of `session.sync`: enough for the last few turns. */
export const RECENT_MESSAGES = 40;
const HISTORY_PAGE = 50;
const MAX_PAGES = 20;
/** Sessions whose user messages are kept in memory, least recently used out first. */
export const GOAL_CACHE_SIZE = 300;
/** User messages kept of one session; past that they are not all known. */
export const USER_MESSAGES_KEPT = 200;

const USER_TEXT_CHARS = 16_000;
const MAX_MODEL_PROMPT_SOURCES = 3;

/** What a build reads of a machine; a real `MachineLink` has both. */
export interface ContextLink {
	sessionSync?(a: { sessionId: string; limit?: number }): Promise<SyncResult>;
	sessionHistory?(a: { sessionId: string; before: string; limit: number }): Promise<HistoryPage>;
}

/** A chat branch's user messages; `unread` when the user wrote something outside what was read. */
export type BranchMessages = UserMessageInput[] & { unread?: boolean };

export interface RecordedOrigin {
	origin: "typed" | "command" | "schedule" | "schedule-model" | "chat";
	writer?: "chat" | "agent";
	/** The chat behind a `chat` prompt. */
	conversationId?: ObjectId;
	chatMessageId?: string;
}

/** Cerea's own records, behind an interface so a spec can stand in for them. */
export interface ContextStore {
	/** The recorded origins among `ids` (`code/messageOrigins.ts`). */
	origins(
		userId: ObjectId,
		deviceId: string,
		sessionId: string,
		ids: string[]
	): Promise<Map<string, RecordedOrigin>>;
	/** The chat that started or last prompted the session, and its turn that did, when known. */
	chatOf(
		userId: ObjectId,
		deviceId: string,
		sessionId: string
	): Promise<{ conversationId: ObjectId; messageId?: string } | null>;
	/**
	 * What the user typed in a conversation's current branch (part 1's `userMessagesOf`), up to the
	 * chat's turn `leafId` and what came after it, else up to its newest message.
	 */
	branchMessages(
		userId: ObjectId,
		conversationId: ObjectId,
		leafId?: string
	): Promise<BranchMessages>;
}

export interface MachineContextDeps {
	store: ContextStore;
	/** True when the machine's backend can page the transcript (`historyPaging`). */
	pagingCapable: (deviceId: string) => boolean;
	budgetMs: () => number;
}

/** One transcript message, reduced to what the build reads. */
interface Seen {
	id: string;
	role: "user" | "assistant";
	createdAt: string;
	clientMessageId?: string;
	sentBy: boolean;
	/** The machine marked it as a slash command run (`message.command`). */
	hasCommand: boolean;
	/** A user message's own text; for a slash command `/name arguments`, never the expanded text. */
	text: string;
	parts: Part[];
	/** The text was shortened to be kept. */
	cut?: boolean;
}

function normalise(entry: { message: WireMessage; parts: Part[] }): Seen {
	const { message, parts } = entry;
	const own = (parts ?? [])
		.filter((p): p is Extract<Part, { type: "text" }> => p.type === "text" && !p.synthetic)
		.map((p) => p.text)
		.join("\n");
	const text = message.command
		? `/${message.command.name} ${message.command.arguments ?? ""}`.trim()
		: own;
	return {
		id: message.id,
		role: message.role,
		createdAt: message.createdAt,
		...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}),
		sentBy: !!message.sentBy,
		hasCommand: !!message.command,
		text: message.role === "user" ? text : own,
		parts: parts ?? [],
	};
}

// -- the session cache ----------------------------------------------------------------------------

/** A small least-recently-used map. */
class Lru<V> {
	private readonly map = new Map<string, V>();
	constructor(private readonly max: number) {}
	get(key: string): V | undefined {
		const hit = this.map.get(key);
		if (hit !== undefined) {
			this.map.delete(key);
			this.map.set(key, hit);
		}
		return hit;
	}
	put(key: string, value: V): void {
		this.map.delete(key);
		this.map.set(key, value);
		while (this.map.size > this.max) {
			const oldest = this.map.keys().next().value;
			if (oldest === undefined) break;
			this.map.delete(oldest);
		}
	}
	clear(): void {
		this.map.clear();
	}
	values(): V[] {
		return [...this.map.values()];
	}
}

/** A stretch of a session's transcript reduced to its user messages. */
interface Segment {
	/** Oldest first. */
	users: Seen[];
	/** The newest message the stretch covers. */
	head: string;
	/** The cursor to page back from; absent once the stretch reaches the session's start. */
	before?: string;
	/** Messages were dropped to keep within `USER_MESSAGES_KEPT`. */
	over?: boolean;
	/** An older read, joined to this one once paging back meets its `head`. */
	older?: Segment;
}

const sessions = new Lru<Segment>(GOAL_CACHE_SIZE);
// Single flight: reviews of one session that overlap read its history one at a time.
const searches = new Map<string, Promise<Segment>>();

/** The key: the user too, so a session id of another user can never hit it. */
function sessionKey(userId: ObjectId, deviceId: string, sessionId: string): string {
	return `${userId.toString()}:${deviceId}:${sessionId}`;
}

export function _resetMachineContextCache(): void {
	sessions.clear();
	searches.clear();
}
/** Sessions read to their start. */
export function _goalCacheSize(): number {
	return sessions.values().filter((s) => s.before === undefined).length;
}
/** Sessions whose read is still to be finished. */
export function _resumeCacheSize(): number {
	return sessions.values().filter((s) => s.before !== undefined).length;
}

// -- reading the machine -----------------------------------------------------------------------------

/** A user message as it is kept: no tool parts, its text capped (head and tail). */
function kept(m: Seen): Seen {
	if (m.text.length <= USER_TEXT_CHARS) return { ...m, parts: [] };
	const half = USER_TEXT_CHARS / 2;
	return {
		...m,
		parts: [],
		text: `${m.text.slice(0, half)}…${m.text.slice(-half)}`,
		cut: true,
	};
}

/** The user messages of `messages`; one with no text and no id says nothing and is not kept. */
function usersOf(messages: Seen[]): Seen[] {
	return messages
		.filter((m) => m.role === "user" && (m.text.trim() || m.clientMessageId || m.hasCommand))
		.map(kept);
}

/** `older` then `newer`, each message once, within `USER_MESSAGES_KEPT` (the oldest one stays). */
function joined(older: Seen[], newer: Seen[]): { users: Seen[]; over: boolean } {
	const known = new Set(newer.map((m) => m.id));
	const all = [...older.filter((m) => !known.has(m.id)), ...newer];
	if (all.length <= USER_MESSAGES_KEPT) return { users: all, over: false };
	return { users: [all[0], ...all.slice(1 - USER_MESSAGES_KEPT)], over: true };
}

const timeOf = (m: Seen) => Date.parse(m.createdAt);

/**
 * Completes `seg`, built from the window `read`, back to the session's start: pages older messages
 * until they meet what was read before, or the start. Stops at `deadline` (and when one page does
 * not answer in time) and after `MAX_PAGES`, keeping the cursor reached for the next review.
 */
async function pageBack(
	key: string,
	link: ContextLink,
	sessionId: string,
	seg: Segment,
	read: Seen[],
	deadline: number
): Promise<Segment> {
	const history = link.sessionHistory;
	const ids = new Set(read.map((m) => m.id));
	let oldest = Math.min(...read.map(timeOf).filter((t) => !Number.isNaN(t)));
	for (let page = 0; ;) {
		// Met what was read before: the session holds it still, and so everything older than it.
		while (seg.older && ids.has(seg.older.head)) {
			const old: Segment = seg.older;
			// What should have been among the messages just read and was not is gone (reverted).
			const still = old.users.filter((m) => !ids.has(m.id) && !(timeOf(m) > oldest));
			const { users, over } = joined(still, seg.users);
			seg = {
				users,
				head: seg.head,
				before: old.before,
				over: over || seg.over || old.over,
				older: old.older,
			};
		}
		if (seg.before === undefined) {
			// The start: an older read that was never met holds messages that are gone.
			delete seg.older;
			break;
		}
		const left = deadline - Date.now();
		if (!history || !seg.before || page >= MAX_PAGES || left <= 0) break;
		const before = seg.before;
		const h = await within(
			Promise.resolve().then(() => history.call(link, { sessionId, before, limit: HISTORY_PAGE })),
			left
		);
		if (!h) break; // late or failed: this cursor is tried again next time
		page++;
		const messages = (h.messages ?? []).map(normalise);
		for (const m of messages) {
			ids.add(m.id);
			const t = timeOf(m);
			if (t < oldest) oldest = t;
		}
		const { users, over } = joined(usersOf(messages), seg.users);
		seg = {
			...seg,
			users,
			over: over || seg.over,
			// "More, but no cursor" is not the start.
			before: h.hasMore ? (h.before ?? "") : undefined,
		};
	}
	// A chain of reads that never met grows no further than this.
	if (seg.older?.older) seg.older = { ...seg.older, older: undefined };
	sessions.put(key, seg);
	return seg;
}

interface Gathered {
	/** The newest messages, oldest first; unset when `session.sync` failed or timed out. */
	recent?: Seen[];
	/** Prompts waiting for the running turn. */
	queued?: Array<{ id: string; text: string }>;
	/** The session's user messages, oldest first: all of them when `whole`. */
	users?: Seen[];
	/** `users` reaches the session's start and nothing was dropped. */
	whole?: boolean;
	/** `users` reaches the session's start (its first is the goal), though some may be dropped. */
	started?: boolean;
}

function take(out: Gathered, seg: Segment): void {
	out.users = seg.users;
	out.started = seg.before === undefined;
	out.whole = seg.before === undefined && !seg.over;
}

async function gatherTranscript(
	link: ContextLink,
	deps: MachineContextDeps,
	userId: ObjectId,
	deviceId: string,
	sessionId: string,
	deadline: number,
	out: Gathered
): Promise<void> {
	if (!link.sessionSync) throw new Error("no sync on this link");
	const paging = deps.pagingCapable(deviceId);
	const r = await link.sessionSync({ sessionId, ...(paging ? { limit: RECENT_MESSAGES } : {}) });
	if (!("snapshot" in r)) throw new Error("no snapshot");
	const snap = r.snapshot;
	const all = (snap.messages ?? []).map(normalise);
	const key = sessionKey(userId, deviceId, sessionId);
	out.queued = (snap.queued ?? []).map(({ id, text }) => ({ id, text }));
	const window: Segment = {
		...joined([], usersOf(all)),
		head: all.at(-1)?.id ?? "",
		...(paging && snap.hasMore === true ? { before: snap.before ?? "" } : {}),
	};
	// Only the newest messages are the window, as on a machine that pages.
	out.recent = paging ? all : all.slice(-RECENT_MESSAGES);
	take(out, window);
	if (!paging) return;
	// The snapshot is the whole transcript: whatever was kept before is replaced.
	if (window.before === undefined) {
		sessions.put(key, window);
		return;
	}
	for (let other = searches.get(key); other; other = searches.get(key)) {
		const done = await within(
			other.then(() => true),
			deadline - Date.now()
		);
		if (!done) return;
	}
	const older = sessions.get(key);
	const search = pageBack(
		key,
		link,
		sessionId,
		{ ...window, ...(older ? { older } : {}) },
		all,
		deadline
	).finally(() => searches.delete(key));
	searches.set(key, search);
	take(out, await search);
}

/** The reviewed call's message: its id, else the message holding a tool part with its call id. */
function reviewedMessage(recent: Seen[], request: PermissionRequest): Seen | undefined {
	return (
		(request.messageId ? recent.find((m) => m.id === request.messageId) : undefined) ??
		(request.callId
			? recent.find((m) => m.parts.some((p) => p.type === "tool" && p.callId === request.callId))
			: undefined)
	);
}

function priorCallsOf(recent: Seen[], request: PermissionRequest): PriorCall[] {
	const home = reviewedMessage(recent, request);
	const calls: PriorCall[] = [];
	for (const m of recent) {
		if (m.role !== "assistant") continue;
		for (const p of m.parts) {
			if (p.type !== "tool") continue;
			if (request.callId && p.callId === request.callId) continue;
			const done = p.status === "completed" || p.status === "error";
			calls.push({
				name: p.tool,
				args: p.input ?? {},
				result: done ? capResult(p.output ?? p.error ?? "") : "",
				...(p.status === "completed" ? {} : { completed: false }),
				// The rest of the reviewed call's own round that has not finished.
				...(home && m.id === home.id && !done ? { sameRound: true } : {}),
			});
		}
	}
	return calls;
}

/** The agent's own last words before the reviewed call, in the message that holds it. */
function explanationOf(recent: Seen[], request: PermissionRequest): string | undefined {
	const home = reviewedMessage(recent, request);
	if (!home) return undefined;
	let said: string | undefined;
	for (const p of home.parts) {
		if (p.type === "tool" && p.callId === request.callId) break;
		if (p.type === "text" && !p.synthetic && p.text.trim()) said = p.text;
	}
	return said;
}

// -- the user's words and the model's prompts ------------------------------------------------------------

const SCHEDULE_HEADER = /^\[Scheduled run of [^\n]*\]\n\n/;

function writerLabel(o: RecordedOrigin): string {
	if (o.origin === "chat") return "the chat assistant";
	return o.writer === "chat" ? "the chat assistant (schedule)" : "a coding agent (schedule)";
}

interface Split {
	user: UserMessageInput[];
	model: Array<ModelPromptInput & { at: string }>;
	/** A message that may be the user's and nothing vouches for: it is left out. */
	unvouched: boolean;
	/** The chats whose assistant prompted the session. */
	chats: string[];
}

/**
 * For each `clientMessageId`, the one message that may claim it: the oldest of those carrying it
 * (a replayed or copied id is never a second message of the user's).
 */
function claimants(messages: Seen[]): Map<string, Seen> {
	const time = (m: Seen) => {
		const t = Date.parse(m.createdAt);
		return Number.isNaN(t) ? undefined : t;
	};
	const oldest = new Map<string, Seen>();
	for (const m of messages) {
		if (m.role !== "user" || !m.clientMessageId) continue;
		const held = oldest.get(m.clientMessageId);
		const a = held && time(held);
		const b = time(m);
		// Equal or unreadable times keep the one met first (`messages` is oldest first).
		if (!held || (a !== undefined && b !== undefined && b < a)) oldest.set(m.clientMessageId, m);
	}
	return oldest;
}

function splitMessages(messages: Seen[], origins: Map<string, RecordedOrigin>): Split {
	const user: UserMessageInput[] = [];
	const model: Split["model"] = [];
	const chats: string[] = [];
	let unvouched = false;
	const claimed = claimants(messages);
	for (const m of messages) {
		// Another session wrote it (`session_send`): not the user's.
		if (m.role !== "user" || m.sentBy || !m.text.trim()) continue;
		// Nothing vouches for it (no id, a second use of an id, or no record): not counted as the
		// user's, though it may be theirs (typed on the computer, say).
		const o =
			m.clientMessageId && claimed.get(m.clientMessageId) === m
				? origins.get(m.clientMessageId)
				: undefined;
		if (!o) {
			unvouched = true;
			continue;
		}
		if (o.origin === "typed") user.push({ text: m.text, origin: "typed", at: m.createdAt });
		else if (o.origin === "command") {
			// Only with the machine's own marker is `m.text` the user's `/name arguments`; without it
			// the text may be the expanded template.
			if (m.hasCommand) user.push({ text: m.text, origin: "typed", at: m.createdAt });
			else unvouched = true;
		} else if (o.origin === "schedule") {
			user.push({ text: m.text.replace(SCHEDULE_HEADER, ""), origin: "schedule", at: m.createdAt });
		} else {
			if (o.origin === "chat") chats.push(o.conversationId?.toString() ?? "");
			model.push({
				writer: writerLabel(o),
				text: m.text.replace(SCHEDULE_HEADER, ""),
				at: m.createdAt,
			});
		}
	}
	return { user, model, unvouched, chats };
}

/**
 * The prompts waiting for the running turn that are the user's, as their newest messages. One with no
 * record is not theirs; a command's waiting text may be the expanded template, so it cannot be shown
 * (`unvouched`).
 */
function queuedMessages(
	queued: Array<{ id: string; text: string }>,
	origins: Map<string, RecordedOrigin>,
	sent: Seen[]
): { user: UserMessageInput[]; unvouched: boolean } {
	const inTranscript = new Set(sent.map((m) => m.clientMessageId));
	const user: UserMessageInput[] = [];
	let unvouched = false;
	const at = new Date();
	for (const q of queued) {
		const o = origins.get(q.id);
		if (!o || inTranscript.has(q.id)) continue;
		if (o.origin === "typed") user.push({ text: q.text, origin: "typed", at });
		else if (o.origin === "schedule") {
			user.push({ text: q.text.replace(SCHEDULE_HEADER, ""), origin: "schedule", at });
		} else if (o.origin === "command") unvouched = true;
	}
	return { user, unvouched };
}

function byTime<T extends { at?: Date | string }>(items: T[]): T[] {
	const t = (x: T) => {
		const d = x.at instanceof Date ? x.at : x.at ? new Date(x.at) : null;
		return d && !Number.isNaN(d.getTime()) ? d.getTime() : 0;
	};
	return items
		.map((item, i) => ({ item, i }))
		.sort((a, b) => t(a.item) - t(b.item) || a.i - b.i)
		.map((x) => x.item);
}

/** Resolves to `undefined` when `ms` pass first; the work goes on, its late results unread. */
function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	work.catch(() => undefined);
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
		(timer as { unref?: () => void }).unref?.();
		work.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			() => {
				clearTimeout(timer);
				resolve(undefined);
			}
		);
	});
}

// -- the build -----------------------------------------------------------------------------------

export interface MachineContextArgs {
	userId: ObjectId;
	deviceId: string;
	/** The session whose ask is reviewed (a sub-agent's own id when it asked). */
	sessionId: string;
	/** The top-level ancestor, when it is another session than `sessionId`: the user's words are its. */
	rootSessionId?: string;
	request: PermissionRequest;
	/** The reviewed call's own command and path (`targetsOf`), for part 4. */
	command?: string;
	path?: string;
	link: ContextLink;
	deps: MachineContextDeps;
}

export async function buildMachineContext(
	a: MachineContextArgs
): Promise<ReviewContext | undefined> {
	const deadline = Date.now() + a.deps.budgetMs();
	const left = () => deadline - Date.now();
	const rootId = a.rootSessionId && a.rootSessionId !== a.sessionId ? a.rootSessionId : undefined;
	// What the session did (parts 2 and 4) is its own window; what the user asked is the root's.
	const own: Gathered = {};
	const rootGot: Gathered = {};
	const ask = rootId ? rootGot : own;
	const userSession = rootId ?? a.sessionId;
	// A timeout and a failure both leave `got` as far as it got: what arrived in time is read.
	const transcript = within(
		gatherTranscript(a.link, a.deps, a.userId, a.deviceId, a.sessionId, deadline, own),
		left()
	);
	const rootTranscript = rootId
		? within(
				gatherTranscript(a.link, a.deps, a.userId, a.deviceId, rootId, deadline, rootGot),
				left()
			)
		: undefined;
	// The chat's own typed words are read at the same time: they need nothing from the machine.
	// `[]` is "no chat"; `undefined` is "could not be read".
	let chatId: string | undefined;
	const chatWords = within(
		(async (): Promise<BranchMessages> => {
			const chat = await a.deps.store.chatOf(a.userId, a.deviceId, userSession);
			if (!chat) return [];
			chatId = chat.conversationId.toString();
			return a.deps.store.branchMessages(a.userId, chat.conversationId, chat.messageId);
		})(),
		left()
	);
	const [, , chat] = await Promise.all([transcript, rootTranscript, chatWords]);
	// A snapshot copy: nothing that lands after the deadline is read.
	const recent = ask.recent ? [...ask.recent] : undefined;
	const seen = [...(ask.users ?? [])];
	const { whole, started } = ask;
	const queued = [...(ask.queued ?? [])];
	const ownRecent = own.recent ? [...own.recent] : undefined;
	const ownUsers = [...(own.users ?? [])];

	const ids = [
		...new Set([
			...seen.flatMap((m) => (m.clientMessageId ? [m.clientMessageId] : [])),
			...queued.map((q) => q.id),
		]),
	];
	const origins =
		ids.length > 0
			? await within(a.deps.store.origins(a.userId, a.deviceId, userSession, ids), left())
			: new Map<string, RecordedOrigin>();

	// Without the origins nothing vouches for any message of the session: its part of part 1 is
	// missing, and so is part 4, which is checked against the user's words. The chat's own stamped
	// words do not depend on them and are kept.
	const split = origins ? splitMessages(seen, origins) : undefined;
	const waiting = origins ? queuedMessages(queued, origins, seen) : undefined;
	const userMessages = [
		...byTime([...(chat ?? []), ...(split?.user ?? [])]),
		// Typed while the turn runs: newer than everything else.
		...(waiting?.user ?? []),
	];
	const modelPrompts: ModelPromptInput[] = split
		? (split.model.length > MAX_MODEL_PROMPT_SOURCES
				? [split.model[0], ...split.model.slice(-(MAX_MODEL_PROMPT_SOURCES - 1))]
				: split.model
			).map(({ writer, text }) => ({ writer, text }))
		: [];
	// A sub-agent's first message is the delegating agent's prompt: a model's text, never the user's.
	const brief = rootId
		? own.started
			? ownUsers[0]
			: ownRecent?.find((m) => m.role === "user" && m.text.trim())
		: undefined;
	if (brief?.text.trim()) {
		modelPrompts.unshift({ writer: "the delegating agent", text: brief.text });
	}

	const ctx = buildReviewContext({
		userMessages,
		...(ownRecent ? { priorCalls: priorCallsOf(ownRecent, a.request) } : {}),
		...(rootId && recent ? { otherCalls: priorCallsOf(recent, a.request) } : {}),
		...(ownRecent ? { agentExplanation: explanationOf(ownRecent, a.request) } : {}),
		modelPrompts,
		reviewedArgs: {
			...(a.command ? { command: a.command } : {}),
			...(a.path ? { path: a.path } : {}),
		},
	});

	if (!split) ctx.targets = null;
	// What the reader should know part 1 does not hold.
	const notes: string[] = [];
	if (chat === undefined) notes.push("The chat's messages could not be read in time.");
	if (!recent) notes.push("The session's own messages could not be read in time.");
	else if (!split) {
		notes.push(
			"The session's own messages were left out: who wrote them could not be identified in time."
		);
	} else if (!started) {
		notes.push("The session's first message could not be read in time.");
	} else if (!whole) {
		notes.push("Some of the session's messages are not shown.");
	}

	// The user's words may also be missing without a line to say so.
	const elsewhere =
		// The chat: written outside the branch read, with no record of who wrote it, or a chat that
		// prompted the session and was not read.
		!!chat?.unread ||
		!!chat?.some((m) => !m.origin) ||
		!!split?.chats.some((id) => id !== chatId) ||
		(chatId !== undefined && chat?.length === 0) ||
		// The session: not vouched for, or shortened to be kept.
		!!split?.unvouched ||
		!!waiting?.unvouched ||
		seen.some((m) => m.cut) ||
		// A sub-agent's own session: the user can write there too.
		(rootId !== undefined &&
			(!own.whole ||
				!!own.queued?.length ||
				ownUsers.some((m) => m !== brief && !m.sentBy && m.text.trim())));
	if (notes.length || elsewhere) markUnread(ctx, notes);

	// Nothing shown, because something could not be read; not because nothing matched.
	if (!ctx.userWords && notes.length) ctx.userWordsUnread = true;
	if (!ctx.userWords && !ctx.targets && !ctx.agentDid && !ctx.modelPrompts) return undefined;
	return ctx;
}
