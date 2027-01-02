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
 * `requestsKnown` is also false where the user's words may not all be theirs: a message the composer
 * saw text pasted or quoted into (or, when nothing tracked that, one of more than one line), a
 * message another session sent, a sub-agent below another sub-agent, and, on an engine other than
 * opencode, a session Cerea has no record of creating.
 *
 * The finished commands of everything read are counted, by hash, so that one that already ran is
 * said however long ago it did; a command still waiting or running counts nowhere.
 *
 * Every record of the session is read too: a prompt of the user's that Cerea sent and that is
 * neither in the transcript nor waiting means something is missing, as does a waiting prompt with
 * no record, an attached file that is not a picture, or an answered question card.
 *
 * Whatever cannot be built in time is left out; the frame says so. `requestsKnown` is true only when
 * the user's words are all there, complete: whenever something they wrote may be missing it is false,
 * and the stricter default policy is sent. A build that gets nothing at all returns `undefined`, and
 * the review is then exactly the one that was sent before ADR 0156.
 */
import { createHash } from "node:crypto";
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
	commandOf,
	isUnseenFile,
	markUnread,
	pasteMarks,
	type NarrowBudget,
	withAttachedLine,
	withPictureLine,
	type ModelPromptInput,
	type PriorCall,
	type UserMessageInput,
} from "./context";
import { capResult } from "./runHistory";
import { approvalLine, type ApprovalRecord } from "./approvals";
import { workingDir } from "./askTargets";
import { narrowContext, type BodySize } from "./narrow";
import { SCHEDULE_HEADER } from "#lib/server/schedules/runHeader.ts";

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
/** Characters of user text kept of one session; past that they are not all known. */
export const USER_CHARS_KEPT = 64_000;
/** Distinct commands, and command runs, counted of one session; past that they are not all known. */
export const COMMANDS_KEPT = 5000;
export const COMMAND_RUNS_KEPT = 20_000;

const USER_TEXT_CHARS = 16_000;
const MAX_MODEL_PROMPT_SOURCES = 3;

/** What a build reads of a machine; a real `MachineLink` has both. */
export interface ContextLink {
	sessionSync?(a: { sessionId: string; limit?: number }): Promise<SyncResult>;
	sessionHistory?(a: { sessionId: string; before: string; limit: number }): Promise<HistoryPage>;
}

/**
 * A chat branch's user messages; `unread` when the user wrote something outside what was read.
 * `userIds` are the ids of every user message of the conversation at the time of the read.
 */
export type BranchMessages = UserMessageInput[] & { unread?: boolean; userIds?: string[] };

export interface RecordedOrigin {
	origin: "typed" | "command" | "schedule" | "schedule-model" | "chat";
	writer?: "chat" | "agent";
	/** The chat behind a `chat` prompt. */
	conversationId?: ObjectId;
	chatMessageId?: string;
	/** Attached files that are not images; absent when none, and on records older than the field. */
	files?: number;
	/** Attached pictures; absent when none. */
	pictures?: number;
	/** What the composer saw of pasted or quoted text; absent when nothing tracked it. */
	pasted?: boolean;
	/** The prompt never reached the agent: withdrawn from the queue, or refused. */
	withdrawn?: true;
	/** The server's time of the send. */
	at?: Date;
}

/** What a build read of the user's words, to look for newer ones before an allow is sent. */
export interface BuildRead {
	/** The user's session, and a sub-agent's own. */
	sessionIds: string[];
	/** Ids of the records read. */
	records: string[];
	/** Ids of the waiting prompts that are shown: one withdrawn meanwhile ends an allow. */
	waiting?: string[];
	chat?: { conversationId: ObjectId; userIds: string[] };
	/** The session's chat could not be read: newer words cannot be ruled out. */
	chatUnknown?: boolean;
	/** The same read, built again for a request the model found too large. */
	narrow?: (size: BodySize) => ReviewContext | undefined;
}

/** Cerea's own records, behind an interface so a spec can stand in for them. */
export interface ContextStore {
	/**
	 * Every record of a session by message id; `more` when there are too many to read, `created`
	 * when Cerea recorded that it created the session.
	 */
	records(
		userId: ObjectId,
		deviceId: string,
		sessionId: string
	): Promise<{ records: Map<string, RecordedOrigin>; more: boolean; created?: boolean }>;
	/** What the user allowed on cards of these sessions. */
	approvals(userId: ObjectId, deviceId: string, sessionIds: string[]): Promise<ApprovalRecord[]>;
	/** True when the user has sent something since `read`. */
	newerUserWords(userId: ObjectId, read: BuildRead & { deviceId: string }): Promise<boolean>;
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
	/** A user message's attached files that are not images. */
	files: number;
	/** A user message's attached pictures. */
	pictures: number;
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
	const attached =
		message.role === "user"
			? (parts ?? []).filter((p): p is Extract<Part, { type: "file" }> => p.type === "file")
			: [];
	const files = attached.filter((p) => isUnseenFile(p.mime)).length;
	return {
		id: message.id,
		role: message.role,
		createdAt: message.createdAt,
		...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}),
		sentBy: !!message.sentBy,
		hasCommand: !!message.command,
		text: message.role === "user" ? text : own,
		parts: parts ?? [],
		files,
		pictures: attached.length - files,
	};
}

/** Tools through which an agent asks the user something: opencode's own, and galopin's `ask_user`. */
const QUESTION_TOOL = /^(question|plan_enter|plan_exit)$|ask[ _-]?user|exit[ _-]?plan/i;

/** A question the user answered: the answer is the tool's output, which is not read. */
function answeredQuestion(p: Part): boolean {
	if (p.type !== "tool" || p.status !== "completed") return false;
	const questions = p.input?.["questions"];
	return (
		QUESTION_TOOL.test(p.tool) ||
		(Array.isArray(questions) && questions.length > 0) ||
		!!p.output?.startsWith("The person answered:")
	);
}

const holdsAnswer = (messages: Seen[]) => messages.some((m) => m.parts.some(answeredQuestion));

// -- the commands that ran ------------------------------------------------------------------------

/**
 * The finished commands of a stretch of a transcript, by message, so that a message read twice
 * counts once and its newer reading wins. Short hashes are kept, never a command's text.
 */
interface Ran {
	byMessage: Map<string, string[]>;
	/** Messages that held a command not finished when read: it may have finished since. */
	open: Set<string>;
	/** Not every run is counted. */
	lost: boolean;
}

const commandHash = (command: string) =>
	createHash("sha256").update(command).digest("base64url").slice(0, 16);

function capped(ran: Ran): Ran {
	const distinct = new Set<string>();
	let runs = 0;
	for (const hashes of ran.byMessage.values()) {
		for (const h of hashes) distinct.add(h);
		runs += hashes.length;
	}
	if (distinct.size <= COMMANDS_KEPT && runs <= COMMAND_RUNS_KEPT) return ran;
	return { byMessage: new Map(), open: ran.open, lost: true };
}

function ranIn(messages: Seen[]): Ran {
	const byMessage = new Map<string, string[]>();
	const open = new Set<string>();
	for (const m of messages) {
		if (m.role !== "assistant") continue;
		for (const p of m.parts) {
			if (p.type !== "tool") continue;
			const command = commandOf(p.input);
			if (command === undefined) continue;
			if (p.status === "completed") {
				const hashes = byMessage.get(m.id) ?? [];
				hashes.push(commandHash(command));
				byMessage.set(m.id, hashes);
			} else if (p.status !== "error") open.add(m.id);
		}
	}
	return capped({ byMessage, open, lost: false });
}

/** `older` with `newer`: a message that was read again (`read`) is taken from `newer` alone. */
function ranWith(older: Ran, newer: Ran, read: { has(id: string): boolean }): Ran {
	return capped({
		byMessage: new Map([
			...[...older.byMessage].filter(([id]) => !read.has(id)),
			...newer.byMessage,
		]),
		open: new Set([...[...older.open].filter((id) => !read.has(id)), ...newer.open]),
		lost: older.lost || newer.lost,
	});
}

function timesRan(ran: Ran, command: string): number {
	const hash = commandHash(command);
	let n = 0;
	for (const hashes of ran.byMessage.values()) n += hashes.filter((h) => h === hash).length;
	return n;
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
	delete(key: string): void {
		this.map.delete(key);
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
	/** The newest message the stretch covers, by id and time. */
	head: string;
	headAt: string;
	/** The machine process the stretch was read from: another one may number its messages anew. */
	epoch: string;
	/** A question the user answered is in the stretch. */
	asked: boolean;
	/** The commands that ran in the stretch. */
	ran: Ran;
	/** The cursor to page back from; absent once the stretch reaches the session's start. */
	before?: string;
	/** Messages were dropped to keep within `USER_MESSAGES_KEPT` or `USER_CHARS_KEPT`. */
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
		.filter(
			(m) =>
				m.role === "user" &&
				(m.text.trim() || m.clientMessageId || m.hasCommand || m.files || m.pictures)
		)
		.map(kept);
}

/**
 * `older` then `newer`, each message once, within `USER_MESSAGES_KEPT` and `USER_CHARS_KEPT`: the
 * oldest one stays, then the newest that fit.
 */
function joined(older: Seen[], newer: Seen[]): { users: Seen[]; over: boolean } {
	const known = new Set(newer.map((m) => m.id));
	const all = [...older.filter((m) => !known.has(m.id)), ...newer];
	let chars = all.reduce((n, m) => n + m.text.length, 0);
	if (all.length <= USER_MESSAGES_KEPT && chars <= USER_CHARS_KEPT) {
		return { users: all, over: false };
	}
	chars = all[0].text.length;
	let from = all.length;
	while (from > 1 && all.length - from + 1 < USER_MESSAGES_KEPT) {
		if (chars + all[from - 1].text.length > USER_CHARS_KEPT) break;
		chars += all[--from].text.length;
	}
	return { users: [all[0], ...all.slice(from)], over: true };
}

/**
 * Completes `seg`, built from the window `read`, back to the session's start: pages older messages
 * until they meet what was read before, or the start. Stops at `deadline` (and when one page does
 * not answer in time) and after `MAX_PAGES`, keeping the cursor reached for the next review. A page
 * with nothing in it, or "more" with no cursor, is never the start.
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
	/** The messages read now, by id, with their times. */
	const got = new Map(read.map((m) => [m.id, m.createdAt]));
	for (let page = 0; ;) {
		// Met what was read before: the session holds it still, and so everything older than it.
		while (seg.older && got.get(seg.older.head) === seg.older.headAt) {
			const old: Segment = seg.older;
			const { users, over } = joined(old.users, seg.users);
			seg = {
				...seg,
				users,
				before: old.before,
				over: over || seg.over || old.over,
				asked: seg.asked || old.asked,
				// `got` is everything read now, the messages of `old` it met included. One not read again
				// that had a command still running may have finished it unseen.
				ran: ranWith(
					{ ...old.ran, lost: old.ran.lost || [...old.ran.open].some((id) => !got.has(id)) },
					seg.ran,
					got
				),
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
		// We asked because there was more: a cursor that leads to nothing is not the start.
		if (!messages.length) {
			seg = { ...seg, before: "" };
			break;
		}
		for (const m of messages) got.set(m.id, m.createdAt);
		const { users, over } = joined(usersOf(messages), seg.users);
		seg = {
			...seg,
			users,
			over: over || seg.over,
			asked: seg.asked || holdsAnswer(messages),
			// What was read before this page is newer than it.
			ran: ranWith(ranIn(messages), seg.ran, new Set(seg.ran.byMessage.keys())),
			// "More, but no cursor" is not the start.
			before: h.hasMore ? (h.before ?? "") : undefined,
		};
	}
	// A chain of reads that never met grows no further than this.
	if (seg.older?.older) seg.older = { ...seg.older, older: undefined };
	// With no cursor to go on from, the next review reads afresh.
	if (seg.before === "") sessions.delete(key);
	else sessions.put(key, seg);
	return seg;
}

type Queued = { id: string; text: string; files?: number };

interface Gathered {
	/** The newest messages, oldest first; unset when `session.sync` failed or timed out. */
	recent?: Seen[];
	/** Prompts waiting for the running turn. */
	queued?: Queued[];
	/** The user answered a question card in what was read. */
	asked?: boolean;
	/** The commands that ran, over everything read: all of them when `whole` and not `ran.lost`. */
	ran?: Ran;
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
	out.asked = seg.asked;
	out.ran = seg.ran;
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
	out.queued = (snap.queued ?? []).map(({ id, text, files }) => ({ id, text, files }));
	const window: Segment = {
		...joined([], usersOf(all)),
		head: all.at(-1)?.id ?? "",
		headAt: all.at(-1)?.createdAt ?? "",
		epoch: r.epoch,
		asked: holdsAnswer(all),
		ran: ranIn(all),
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
	const kept = sessions.get(key);
	// Read from another run of the machine process: nothing of it is carried over.
	const older = kept?.epoch === window.epoch ? kept : undefined;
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

function writerLabel(o: RecordedOrigin): string {
	if (o.origin === "chat") return "the chat assistant";
	return o.writer === "chat" ? "the chat assistant (schedule)" : "a coding agent (schedule)";
}

interface Split {
	user: UserMessageInput[];
	model: Array<ModelPromptInput & { at: string }>;
	/** A message that may be the user's and nothing vouches for: it is left out. */
	unvouched: boolean;
	/** A message of the user's came with a file that is not shown. */
	attached: boolean;
	/** Another session wrote into this one. */
	sent: boolean;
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
	let attached = false;
	let sent = false;
	const claimed = claimants(messages);
	for (const m of messages) {
		if (m.role !== "user") continue;
		// Another session wrote it (`session_send`): not the user's, and shown as what it is.
		if (m.sentBy) {
			sent = true;
			if (m.text.trim()) {
				model.push({ writer: "another session", text: m.text, at: m.createdAt });
			}
			continue;
		}
		if (!m.text.trim() && !m.files && !m.pictures) continue;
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
		if (o.origin === "typed" || o.origin === "command" || o.origin === "schedule") {
			// Only with the machine's own marker is a command's `m.text` the user's `/name arguments`;
			// without it the text may be the expanded template.
			if (o.origin === "command" && !m.hasCommand) {
				unvouched = true;
				continue;
			}
			const files = Math.max(o.files ?? 0, m.files);
			if (files) attached = true;
			const own = o.origin === "schedule" ? m.text.replace(SCHEDULE_HEADER, "") : m.text;
			const pictures = Math.max(o.pictures ?? 0, m.pictures);
			user.push({
				text: withPictureLine(withAttachedLine(own, files), pictures),
				...pasteMarks(o.pasted, own),
				// Pictures with no words say nothing the reviewer can read.
				...(pictures && !own.trim() ? { unsure: true } : {}),
				origin: o.origin === "schedule" ? "schedule" : "typed",
				// The server's time of the send; the machine's clock only for a record without one.
				at: o.at ?? m.createdAt,
			});
		} else {
			if (o.origin === "chat") chats.push(o.conversationId?.toString() ?? "");
			if (!m.text.trim()) continue;
			model.push({
				writer: writerLabel(o),
				text: m.text.replace(SCHEDULE_HEADER, ""),
				at: m.createdAt,
			});
		}
	}
	return { user, model, unvouched, attached, sent, chats };
}

/**
 * The prompts waiting for the running turn that are the user's, as their newest messages. One with no
 * record may be theirs, and a command's waiting text may be the expanded template: neither can be
 * shown (`unvouched`).
 */
function queuedMessages(
	queued: Queued[],
	origins: Map<string, RecordedOrigin>,
	sent: Seen[]
): { user: UserMessageInput[]; ids: string[]; unvouched: boolean; attached: boolean } {
	const ids: string[] = [];
	const inTranscript = new Set(sent.map((m) => m.clientMessageId));
	const user: UserMessageInput[] = [];
	let unvouched = false;
	let attached = false;
	for (const q of queued) {
		if (inTranscript.has(q.id)) continue;
		const o = origins.get(q.id);
		if (!o || o.origin === "command") unvouched = true;
		else if (o.origin === "typed" || o.origin === "schedule") {
			// The machine's count of a waiting prompt's files includes its pictures.
			const files = o.files ?? Math.max(0, (q.files ?? 0) - (o.pictures ?? 0));
			if (files) attached = true;
			const own = o.origin === "schedule" ? q.text.replace(SCHEDULE_HEADER, "") : q.text;
			const pictures = o.pictures ?? 0;
			ids.push(q.id);
			user.push({
				text: withPictureLine(withAttachedLine(own, files), pictures),
				...pasteMarks(o.pasted, own),
				...(pictures && !own.trim() ? { unsure: true } : {}),
				origin: o.origin,
				at: o.at ?? new Date(),
			});
		}
	}
	return { user, ids, unvouched, attached };
}

const timeAt = (m: UserMessageInput) => (m.at ? new Date(m.at).getTime() : NaN);

/**
 * The chat's messages and the session's, each kept in its own order, interleaved by time.
 * `contradicted` when the times do not agree with an order, so which came last is not known.
 */
function mergeByTime(
	chat: UserMessageInput[],
	session: UserMessageInput[]
): { messages: UserMessageInput[]; contradicted: boolean } {
	const rising = (list: UserMessageInput[]) =>
		list.every((m, i) => i === 0 || !(timeAt(m) < timeAt(list[i - 1])));
	const contradicted =
		!rising(session) ||
		!rising(chat) ||
		(chat.length > 0 && session.length > 0 && [...chat, ...session].some((m) => !timeAt(m)));
	const messages: UserMessageInput[] = [];
	let c = 0;
	let s = 0;
	while (c < chat.length || s < session.length) {
		const takeSession =
			c >= chat.length || (s < session.length && timeAt(session[s]) < timeAt(chat[c]));
		messages.push(takeSession ? session[s++] : chat[c++]);
	}
	return { messages, contradicted };
}

/** Resolves to `undefined` when `ms` pass first; the work goes on, its late results unread. */
export function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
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
	/** The reviewed session's workspace, as the machine names it. */
	workspaceId?: string;
	/** The asking session's parent; `null` or absent when it has none or it is not known. */
	parentId?: string | null;
	/** The session's engine; absent when not known. */
	backend?: string;
	request: PermissionRequest;
	/** The reviewed call's own command and path (`targetsOf`), for part 4. */
	command?: string;
	/** It runs a command that the ask does not name: whether it ran before cannot be told. */
	commandUnread?: boolean;
	path?: string;
	link: ContextLink;
	deps: MachineContextDeps;
	/** Filled with what was read of the user's words. */
	read?: BuildRead;
}

const USER_ORIGINS = new Set(["typed", "command", "schedule"]);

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
	let chatRow: { conversationId: ObjectId } | undefined;
	const chatWords = within(
		(async (): Promise<BranchMessages> => {
			const chat = await a.deps.store.chatOf(a.userId, a.deviceId, userSession);
			if (!chat) return [];
			chatRow = chat;
			return a.deps.store.branchMessages(a.userId, chat.conversationId, chat.messageId);
		})(),
		left()
	);
	// What the user allowed before, read within the same deadline; late or failed is no line.
	const approved =
		a.command && !a.commandUnread
			? within(
					Promise.resolve().then(() =>
						a.deps.store.approvals(a.userId, a.deviceId, [
							userSession,
							...(rootId ? [a.sessionId] : []),
						])
					),
					left()
				)
			: undefined;
	const [, , chat] = await Promise.all([transcript, rootTranscript, chatWords]);
	// A snapshot copy: nothing that lands after the deadline is read.
	const recent = ask.recent ? [...ask.recent] : undefined;
	const seen = [...(ask.users ?? [])];
	const { whole, started } = ask;
	// Over every message read of the asking session and, for a sub-agent, of the root.
	const command = commandOf({ command: a.command });
	const read = [own.ran, ...(rootId ? [rootGot.ran] : [])].filter((r): r is Ran => !!r);
	const ranBefore = command ? read.reduce((n, r) => n + timesRan(r, command), 0) : 0;
	// The same command still running was asked for once already, and is under way.
	const running =
		!!command &&
		[...(own.recent ?? []), ...(rootId ? (rootGot.recent ?? []) : [])].some((m) =>
			m.parts.some(
				(p) =>
					p.type === "tool" &&
					p.status !== "completed" &&
					p.status !== "error" &&
					p.callId !== a.request.callId &&
					commandOf(p.input) === command
			)
		);
	const uncounted = !!a.commandUnread || running || read.some((r) => r.lost);
	const queued = [...(ask.queued ?? [])];
	const ownRecent = own.recent ? [...own.recent] : undefined;
	const ownUsers = [...(own.users ?? [])];

	// Every record of the user's session, read after the transcript: what it says was sent must be
	// there.
	const records = (session: string) =>
		within(
			Promise.resolve().then(() => a.deps.store.records(a.userId, a.deviceId, session)),
			left()
		);
	const [recorded, ownRecorded] = await Promise.all([
		records(userSession),
		rootId ? records(a.sessionId) : undefined,
	]);
	const origins = recorded?.records;
	const present = new Set([...seen.map((m) => m.clientMessageId), ...queued.map((q) => q.id)]);
	// opencode's transcript is read from its storage, so it is whole. Another engine may be reopened
	// with nothing replayed (ACP `session/resume`), so a snapshot that looks whole is not proof:
	// only Cerea's own record that it created the session says no earlier words exist.
	const replayed = a.backend !== "opencode";
	const unknownStart = replayed && !recorded?.created;
	// Sent by the user as far as Cerea knows, and neither in the transcript nor waiting. On an engine
	// that replays, any prompt Cerea sent that is gone says the transcript is not whole.
	const missing = [...(origins ?? [])].some(
		([id, o]) => !o.withdrawn && (replayed || USER_ORIGINS.has(o.origin)) && !present.has(id)
	);
	if (a.read) {
		a.read.sessionIds = [userSession, ...(rootId ? [a.sessionId] : [])];
		a.read.records = [...(origins?.keys() ?? []), ...(ownRecorded?.records.keys() ?? [])];
		a.read.chatUnknown = chat === undefined;
		const conversationId = chatRow?.conversationId;
		if (conversationId) a.read.chat = { conversationId, userIds: chat?.userIds ?? [] };
	}

	// Without the origins nothing vouches for any message of the session: its part of part 1 is
	// missing, and so is part 4, which is checked against the user's words. The chat's own stamped
	// words do not depend on them and are kept.
	const split = origins ? splitMessages(seen, origins) : undefined;
	const waiting = origins ? queuedMessages(queued, origins, seen) : undefined;
	if (a.read) a.read.waiting = waiting?.ids ?? [];
	const chatId = chatRow?.conversationId.toString();
	// The session's messages keep the transcript's order, the waiting ones after it.
	const { messages: userMessages, contradicted } = mergeByTime(chat ?? [], [
		...(split?.user ?? []),
		...(waiting?.user ?? []),
	]);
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

	const approvals = approvalLine(
		a.command,
		{ workspaceId: a.workspaceId, cwd: workingDir(a.request) },
		(await approved) ?? []
	);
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
	if (seen.some((m) => m.cut)) {
		notes.push("The middle of a very long message is neither shown nor checked.");
	}

	// The user's words may also be missing without a line to say so.
	const elsewhere =
		// The chat: written outside the branch read, with no record of who wrote it, or a chat that
		// prompted the session and was not read.
		!!chat?.unread ||
		// A chat holding another chat's task is not where the user said what they want.
		!!chat?.some((m) => !m.origin || m.origin === "chat") ||
		!!split?.chats.some((id) => id !== chatId) ||
		(chatId !== undefined && chat?.length === 0) ||
		// The session: not vouched for, sent and not there, with a file or a question's answer that
		// is not shown, or in an order not known.
		!!split?.unvouched ||
		!!waiting?.unvouched ||
		!!split?.attached ||
		!!waiting?.attached ||
		!!recorded?.more ||
		missing ||
		unknownStart ||
		!!split?.sent ||
		// A sub-agent of a sub-agent, or of who knows what: the sessions between it and the user's
		// are not read.
		(rootId !== undefined ? a.parentId !== rootId : !!a.parentId) ||
		contradicted ||
		!!ask.asked ||
		uncounted ||
		// A sub-agent's own session: the user can write there too.
		(rootId !== undefined &&
			(!own.whole ||
				!!own.queued?.length ||
				!!own.asked ||
				// What the user sent there is not shown, whether or not the transcript holds it.
				!ownRecorded ||
				ownRecorded.more ||
				[...ownRecorded.records.values()].some((o) => USER_ORIGINS.has(o.origin)) ||
				ownUsers.some(
					(m) => m !== brief && !m.sentBy && (m.text.trim() || m.files || m.pictures)
				)));
	const assemble = (budget?: NarrowBudget): ReviewContext | undefined => {
		const ctx = buildReviewContext({
			...(budget ? { narrow: budget } : {}),
			userMessages,
			...(ownRecent ? { priorCalls: priorCallsOf(ownRecent, a.request) } : {}),
			ranBefore,
			...(ownRecent ? { agentExplanation: explanationOf(ownRecent, a.request) } : {}),
			modelPrompts,
			agentBudget: true,
			reviewedArgs: {
				...(a.command ? { command: a.command } : {}),
				...(a.path ? { path: a.path } : {}),
			},
		});

		if (approvals) ctx.approvals = approvals;
		if (!split) ctx.targets = null;
		if (notes.length || elsewhere) markUnread(ctx, notes);

		// Nothing shown, because something could not be read; not because nothing matched.
		if (!ctx.userWords && notes.length) ctx.userWordsUnread = true;
		if (!ctx.userWords && !ctx.targets && !ctx.agentDid && !ctx.modelPrompts) return undefined;
		return ctx;
	};
	const built = assemble();
	if (built && a.read) a.read.narrow = (size) => narrowContext(assemble, size);
	return built;
}
