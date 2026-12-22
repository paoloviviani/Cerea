/**
 * The reviewer's context for a permission ask from an agent session on a user's computer
 * (ADR 0156, "Agent sessions on users' computers"). The pure parts are `context.ts` and `frame.ts`;
 * this module reads what they need and keeps to a time budget:
 *
 * - the newest messages of the session, with `session.sync` and a limit;
 * - the goal (the session's first user message), by paging back with `session.history` on a machine
 *   that has `historyPaging`, else from the whole snapshot; kept per user and session in an LRU in
 *   memory. Paging stops at the review's deadline, runs once at a time per session, and a search
 *   that did not finish leaves its cursor, so the next review resumes where it stopped;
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
 * An ask from a sub-agent: part 1 and the goal come from the ROOT session (the user talks to it),
 * parts 2 and 4 from the child's own window, and the child's first message (written by the
 * delegating agent) is shown in part 2 as a model's prompt.
 *
 * Whatever cannot be built in time is left out; the frame says so. A build that gets nothing at all
 * returns `undefined`, and the review is then exactly the one that was sent before ADR 0156.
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
/** Goals kept in memory, least recently used out first. */
export const GOAL_CACHE_SIZE = 300;

const GOAL_TEXT_CHARS = 16_000;
const MAX_MODEL_PROMPT_SOURCES = 3;

/** What a build reads of a machine; a real `MachineLink` has both. */
export interface ContextLink {
	sessionSync?(a: { sessionId: string; limit?: number }): Promise<SyncResult>;
	sessionHistory?(a: { sessionId: string; before: string; limit: number }): Promise<HistoryPage>;
}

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
	 * chat's turn `leafId`, else up to its newest message.
	 */
	branchMessages(
		userId: ObjectId,
		conversationId: ObjectId,
		leafId?: string
	): Promise<UserMessageInput[]>;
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

// -- the goal cache -------------------------------------------------------------------------------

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
	delete(key: string): void {
		this.map.delete(key);
	}
	clear(): void {
		this.map.clear();
	}
	get size(): number {
		return this.map.size;
	}
}

/** Where a goal search stopped: the oldest cursor reached, and the best candidate so far. */
interface Resume {
	before: string;
	candidate?: Seen;
}

const goals = new Lru<Seen>(GOAL_CACHE_SIZE);
// A search that ran out of pages or time is resumed from its cursor by the next review, not
// started again from the newest end: a long session is paged through over a few reviews at most.
const resumes = new Lru<Resume>(GOAL_CACHE_SIZE);
// Single flight: reviews of one session that overlap share one search.
const searches = new Map<string, Promise<Found>>();

/** The goal's key: the user too, so a session id of another user can never hit it. */
function goalKey(userId: ObjectId, deviceId: string, sessionId: string): string {
	return `${userId.toString()}:${deviceId}:${sessionId}`;
}

function cachePut(key: string, goal: Seen): void {
	// The goal keeps no tool parts: only its text and ids are ever read again.
	goals.put(key, { ...goal, parts: [], text: goal.text.slice(0, GOAL_TEXT_CHARS) });
	resumes.delete(key);
}

export function _resetMachineContextCache(): void {
	goals.clear();
	resumes.clear();
	searches.clear();
}
export function _goalCacheSize(): number {
	return goals.size;
}
export function _resumeCacheSize(): number {
	return resumes.size;
}

// -- reading the machine -----------------------------------------------------------------------------

interface Gathered {
	/** The newest messages, oldest first; unset when `session.sync` failed or timed out. */
	recent?: Seen[];
	/** Older messages exist behind `recent`. */
	hasMore?: boolean;
	/** The session's first user message, once reached. */
	goal?: Seen;
	/** The session has no user message at all (the goal is known to be absent). */
	noGoal?: boolean;
}

type Found = Pick<Gathered, "goal" | "noGoal">;

/**
 * Pages back from `before` for the session's first user message. Stops at `deadline` (and when one
 * page does not answer in time) and after `MAX_PAGES`, leaving the oldest cursor reached for the
 * next review. The first page of messages is `before`'s, the first user message of the oldest page
 * is the goal.
 */
async function pageBack(
	key: string,
	link: ContextLink,
	sessionId: string,
	startBefore: string,
	startCandidate: Seen | undefined,
	deadline: number
): Promise<Found> {
	const resume = resumes.get(key);
	let before = resume?.before ?? startBefore;
	let candidate = resume?.candidate ?? startCandidate;
	const history = link.sessionHistory;
	if (!history) return {};
	for (let page = 0; before && page < MAX_PAGES; page++) {
		const left = deadline - Date.now();
		if (left <= 0) break;
		const h = await within(
			Promise.resolve().then(() => history.call(link, { sessionId, before, limit: HISTORY_PAGE })),
			left
		);
		if (!h) break; // late or failed: this cursor is tried again next time
		const first = (h.messages ?? []).map(normalise).find((m) => m.role === "user");
		if (first) candidate = first;
		if (!h.hasMore || !h.before) {
			// Nothing older to read: the oldest user message seen is the goal.
			if (candidate) {
				cachePut(key, candidate);
				return { goal: candidate };
			}
			return { noGoal: true };
		}
		before = h.before;
	}
	resumes.put(key, { before, ...(candidate ? { candidate } : {}) });
	return {};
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
	const key = goalKey(userId, deviceId, sessionId);
	if (snap.hasMore !== true || !paging) {
		// The snapshot is the whole transcript: the goal is picked from all of it, and only the
		// newest messages are kept as the window, as on a machine that pages.
		const firstUser = all.find((m) => m.role === "user");
		out.recent = all.slice(-RECENT_MESSAGES);
		out.hasMore = all.length > RECENT_MESSAGES;
		if (firstUser) {
			out.goal = firstUser;
			cachePut(key, firstUser);
		} else out.noGoal = true;
		return;
	}
	out.recent = all;
	out.hasMore = true;
	const cached = goals.get(key);
	if (cached) {
		out.goal = cached;
		return;
	}
	if (!link.sessionHistory) return;
	let search = searches.get(key);
	if (!search) {
		search = pageBack(
			key,
			link,
			sessionId,
			snap.before ?? "",
			all.find((m) => m.role === "user"),
			deadline
		).finally(() => searches.delete(key));
		searches.set(key, search);
	}
	Object.assign(out, await search);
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
	const claimed = claimants(messages);
	for (const m of messages) {
		// Another session wrote it (`session_send`), or nothing vouches for it: not the user's.
		if (m.role !== "user" || m.sentBy || !m.clientMessageId || !m.text.trim()) continue;
		// A second message with an id already used: only the oldest is the one Cerea sent.
		if (claimed.get(m.clientMessageId) !== m) continue;
		const o = origins.get(m.clientMessageId);
		if (!o) continue;
		if (o.origin === "typed") user.push({ text: m.text, origin: "typed", at: m.createdAt });
		else if (o.origin === "command") {
			// Only with the machine's own marker is `m.text` the user's `/name arguments`; without it
			// the text may be the expanded template.
			if (m.hasCommand) user.push({ text: m.text, origin: "typed", at: m.createdAt });
		} else if (o.origin === "schedule") {
			user.push({ text: m.text.replace(SCHEDULE_HEADER, ""), origin: "schedule", at: m.createdAt });
		} else {
			model.push({
				writer: writerLabel(o),
				text: m.text.replace(SCHEDULE_HEADER, ""),
				at: m.createdAt,
			});
		}
	}
	return { user, model };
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
	const chatWords = within(
		(async () => {
			const chat = await a.deps.store.chatOf(a.userId, a.deviceId, userSession);
			return chat
				? await a.deps.store.branchMessages(a.userId, chat.conversationId, chat.messageId)
				: [];
		})(),
		left()
	);
	const [, , chat] = await Promise.all([transcript, rootTranscript, chatWords]);
	// A snapshot copy: nothing that lands after the deadline is read.
	const recent = ask.recent ? [...ask.recent] : undefined;
	const goal = ask.goal;
	const ownRecent = own.recent ? [...own.recent] : undefined;

	const seen: Seen[] = [];
	if (goal && !recent?.some((m) => m.id === goal.id)) seen.push(goal);
	if (recent) seen.push(...recent);

	const ids = [
		...new Set(
			seen.flatMap((m) => (m.role === "user" && m.clientMessageId ? [m.clientMessageId] : []))
		),
	];
	const origins =
		ids.length > 0
			? await within(a.deps.store.origins(a.userId, a.deviceId, userSession, ids), left())
			: new Map<string, RecordedOrigin>();

	// Without the origins nothing vouches for any message of the session: its part of part 1 is
	// missing, and so is part 4, which is checked against the user's words. The chat's own stamped
	// words do not depend on them and are kept.
	const split = origins ? splitMessages(seen, origins) : undefined;
	const userMessages = byTime([...(chat ?? []), ...(split?.user ?? [])]);
	const modelPrompts: ModelPromptInput[] = split
		? (split.model.length > MAX_MODEL_PROMPT_SOURCES
				? [split.model[0], ...split.model.slice(-(MAX_MODEL_PROMPT_SOURCES - 1))]
				: split.model
			).map(({ writer, text }) => ({ writer, text }))
		: [];
	if (rootId) {
		// The child's first message is the delegating agent's prompt: a model's text, never the user's.
		const first =
			own.goal ??
			(own.noGoal ? undefined : ownRecent?.find((m) => m.role === "user" && m.text.trim()));
		if (first?.text.trim())
			modelPrompts.unshift({ writer: "the delegating agent", text: first.text });
	}

	const ctx = buildReviewContext({
		userMessages,
		...(ownRecent ? { priorCalls: priorCallsOf(ownRecent, a.request) } : {}),
		...(ownRecent ? { agentExplanation: explanationOf(ownRecent, a.request) } : {}),
		modelPrompts,
		reviewedArgs: {
			...(a.command ? { command: a.command } : {}),
			...(a.path ? { path: a.path } : {}),
		},
	});

	if (!split) ctx.targets = null;
	if (ctx.userWords) {
		// What the reader should know part 1 does not hold.
		const notes: string[] = [];
		if (chat === undefined) notes.push("The chat's messages could not be read in time.");
		if (!recent) notes.push("The session's own messages could not be read in time.");
		else if (!split) {
			notes.push(
				"The session's own messages were left out: who wrote them could not be identified in time."
			);
		} else if (!goal && !ask.noGoal) {
			notes.push("The session's first message could not be read in time.");
		} else if (goal && ask.hasMore && !recent.some((m) => m.id === goal.id)) {
			notes.push("Messages between the first and the most recent shown were not read.");
		}
		if (notes.length) ctx.userWords += `\n${notes.map((n) => `[${n}]`).join("\n")}`;
	} else if (!split || !recent || chat === undefined) {
		// Nothing shown, because something could not be read; not because nothing matched.
		ctx.userWordsUnread = true;
	}
	if (!ctx.userWords && !ctx.targets && !ctx.agentDid && !ctx.modelPrompts) return undefined;
	return ctx;
}
