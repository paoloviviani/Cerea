/**
 * Previews of a tool call or an artifact while it is being written (ADR 0169, section 7), for
 * readers of a reply other than the request that writes it. A draft holds the whole text so far,
 * so it never travels on the bus: the latest one per reply and item is kept for a short time, in
 * Valkey or else in this process, and the bus only says that it changed. Nothing is replayed, and
 * nothing here is a record: the finished item replaces the draft.
 *
 * The run calls `publishDraft` with each draft it makes and `clearDraft` before it records the
 * finished item (an item id like `index-0` is used again in the next round), and once more when the
 * turn ends. Neither throws or waits.
 *
 * A draft is written only while someone follows the reply (`followDrafts`, which a stream renews):
 * each one holds the whole text so far, so writing them for nobody would cost the square of its
 * length. For the same reason a long text is written less often.
 */
import type { ObjectId } from "mongodb";
import { getBus } from "#lib/server/bus/index.ts";
import { draftChannel, draftFollowChannel } from "#lib/server/bus/channels.ts";
import { logger } from "#lib/server/logger.ts";
import {
	MessageUpdateType,
	type MessageArtifactDraftUpdate,
	type MessageToolDraftUpdate,
} from "#lib/types/MessageUpdate.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

export const DRAFT_TTL_MS = 60_000;
/** At most one write of one item in this long; the latest of what arrived meanwhile follows. */
export const DRAFT_INTERVAL_MS = 250;
/** Up to this much text the interval is the one above; past it, it grows in proportion. */
export const DRAFT_INTERVAL_CHARS = 16 * 1024;
/** How long a reply stays followed after its follower last said so, and how often it says so. */
export const FOLLOW_TTL_MS = 15_000;
export const FOLLOW_RENEW_MS = 5_000;
/** Of an artifact's text, in bytes of UTF-8. */
export const MAX_DRAFT_BYTES = 256 * 1024;
export const MAX_DRAFTS_PER_REPLY = 16;
const MAX_NAME_CHARS = 500;
/** Replies this process holds drafts of without Valkey. */
const MAX_LOCAL_REPLIES = 500;

export type DraftEvent = MessageArtifactDraftUpdate | MessageToolDraftUpdate;
/** `at`: when the run made it, so that one of an earlier round can be told apart. */
export type StoredDraft = DraftEvent & { truncated?: true; at: number };

export interface DraftTurn {
	conversationId: ObjectId;
	messageId: string;
}

const replyKey = ({ conversationId, messageId }: DraftTurn) =>
	`cerea:draft:${conversationId.toString()}:${messageId}`;
const fieldOf = (draft: DraftEvent) => `${draft.type}:${draft.toolCallId}`;

const local = new Map<string, { items: Map<string, string>; expiresAt: number }>();
/** Who is followed, without Valkey: until when. */
const followed = new Map<string, number>();

interface Pace {
	at: number;
	/** The newest draft not written yet. */
	waiting?: { event: DraftEvent; at: number };
	/** Held back because nobody followed. */
	skipped?: boolean;
	timer?: ReturnType<typeof setTimeout>;
}
interface Producer {
	items: Map<string, Pace>;
	/** Stops listening for followers. */
	off: () => void;
}
/** Per reply this process is writing, per item. */
const producers = new Map<string, Producer>();

const followKey = (key: string) => `${key}:followed`;

/**
 * Says that someone is reading a reply's drafts, until the returned function is called. The run
 * writing it hears at once, and writes what it held back.
 */
export function followDrafts(turn: DraftTurn): () => void {
	const key = replyKey(turn);
	const ring = () => getBus().publish(draftFollowChannel(turn.conversationId, turn.messageId));
	const mark = () => {
		const keys = getBus().keys();
		if (keys) {
			keys
				.hashSet(followKey(key), "at", String(Date.now()), FOLLOW_TTL_MS)
				.then(ring)
				.catch((err: unknown) => logger.debug({ err }, "[drafts] not followed"));
			return;
		}
		const now = Date.now();
		if (followed.size >= MAX_LOCAL_REPLIES) {
			for (const [other, until] of followed) if (until <= now) followed.delete(other);
		}
		followed.set(key, now + FOLLOW_TTL_MS);
		ring();
	};
	mark();
	const renew = setInterval(mark, FOLLOW_RENEW_MS);
	renew.unref?.();
	return () => clearInterval(renew);
}

function cut(text: string | undefined): string | undefined {
	return text && text.length > MAX_NAME_CHARS ? safeSlice(text, 0, MAX_NAME_CHARS) : text;
}

function bounded(draft: DraftEvent, at: number): StoredDraft {
	if (draft.type === MessageUpdateType.ToolDraft) {
		return { ...draft, name: cut(draft.name) ?? "", at };
	}
	const base = {
		...draft,
		at,
		...(draft.identifier ? { identifier: cut(draft.identifier) } : {}),
		...(draft.title ? { title: cut(draft.title) } : {}),
		...(draft.command ? { command: cut(draft.command) } : {}),
		...(draft.artifactType ? { artifactType: cut(draft.artifactType) } : {}),
	};
	// A character is at least a byte: no more than this is ever looked at. Text being written can
	// end in half a pair, whose other half the next draft brings.
	const content = safeSlice(draft.content, 0, MAX_DRAFT_BYTES + 1);
	const bytes = Buffer.from(content);
	// Whole only if all of it was looked at: the cut above can end just at the cap.
	if (draft.content.length <= MAX_DRAFT_BYTES + 1 && bytes.length <= MAX_DRAFT_BYTES) {
		return { ...base, content };
	}
	// Cut between characters: a continuation byte is 10xxxxxx.
	let end = MAX_DRAFT_BYTES;
	while ((bytes[end] & 0xc0) === 0x80) end--;
	return { ...base, content: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

function intervalOf(draft: DraftEvent): number {
	const length =
		draft.type === MessageUpdateType.ArtifactDraft
			? Math.min(draft.content.length, MAX_DRAFT_BYTES)
			: 0;
	return DRAFT_INTERVAL_MS * Math.max(1, length / DRAFT_INTERVAL_CHARS);
}

/** Stops the timers of a reply and listening for its followers. */
function forget(key: string) {
	const producer = producers.get(key);
	if (!producer) return;
	for (const pace of producer.items.values()) clearTimeout(pace.timer);
	producer.off();
	producers.delete(key);
}

function sweepLocal(now: number) {
	for (const [key, reply] of local) {
		if (reply.expiresAt > now && local.size <= MAX_LOCAL_REPLIES) break;
		local.delete(key);
		forget(key);
	}
}

function write(turn: DraftTurn, field: string, draft: StoredDraft) {
	const key = replyKey(turn);
	const value = JSON.stringify(draft);
	const ring = () => getBus().publish(draftChannel(turn.conversationId, turn.messageId));
	const keys = getBus().keys();
	if (keys) {
		// Dropped on failure: the next draft carries all of this one.
		keys
			.hashSet(key, field, value, DRAFT_TTL_MS)
			.then(ring)
			.catch((err: unknown) => logger.debug({ err }, "[drafts] not kept"));
		return;
	}
	const now = Date.now();
	const reply = local.get(key) ?? { items: new Map<string, string>(), expiresAt: 0 };
	reply.items.set(field, value);
	reply.expiresAt = now + DRAFT_TTL_MS;
	// Kept in order of last use, so the sweep starts at the oldest.
	local.delete(key);
	local.set(key, reply);
	sweepLocal(now);
	ring();
}

/** Writes an item's waiting draft if the reply is followed, and keeps it for that if not. */
function flush(turn: DraftTurn, field: string, pace: Pace) {
	const key = replyKey(turn);
	clearTimeout(pace.timer);
	pace.timer = undefined;
	const next = pace.waiting;
	if (!next) return;
	pace.at = Date.now();
	const decide = (isFollowed: boolean) => {
		// Cleared while it was asked.
		if (producers.get(key)?.items.get(field) !== pace) return;
		pace.skipped = !isFollowed;
		if (!isFollowed) return;
		// A newer one that arrived meanwhile has its own turn.
		if (pace.waiting === next) pace.waiting = undefined;
		write(turn, field, bounded(next.event, next.at));
	};
	const keys = getBus().keys();
	if (!keys) return decide((followed.get(key) ?? 0) > Date.now());
	void keys.hashGetAll(followKey(key)).then(
		(found) => decide(Object.keys(found).length > 0),
		(err: unknown) => logger.debug({ err }, "[drafts] followers not read")
	);
}

function producerOf(turn: DraftTurn): Producer {
	const key = replyKey(turn);
	let producer = producers.get(key);
	if (producer) return producer;
	const items = new Map<string, Pace>();
	const off = getBus().subscribe(draftFollowChannel(turn.conversationId, turn.messageId), () => {
		for (const [field, pace] of items) if (pace.skipped) flush(turn, field, pace);
	});
	producers.set(key, (producer = { items, off }));
	return producer;
}

export function publishDraft(turn: DraftTurn, event: DraftEvent): void {
	const field = fieldOf(event);
	const { items } = producerOf(turn);
	const known = items.get(field);
	if (!known && items.size >= MAX_DRAFTS_PER_REPLY) return;
	const pace = known ?? { at: 0 };
	items.set(field, pace);

	pace.waiting = { event, at: Date.now() };
	if (pace.timer) return;
	const wait = pace.at + intervalOf(event) - Date.now();
	if (wait <= 0) return flush(turn, field, pace);
	pace.timer = setTimeout(() => flush(turn, field, pace), wait);
	pace.timer.unref?.();
}

/** Forgets one item's draft, or all of the reply's. */
export function clearDraft(turn: DraftTurn, toolCallId?: string): void {
	const key = replyKey(turn);
	const fields =
		toolCallId === undefined
			? undefined
			: [MessageUpdateType.ToolDraft, MessageUpdateType.ArtifactDraft].map(
					(type) => `${type}:${toolCallId}`
				);
	if (!fields) {
		forget(key);
		local.delete(key);
	} else {
		const items = producers.get(key)?.items;
		for (const field of fields) {
			clearTimeout(items?.get(field)?.timer);
			items?.delete(field);
			local.get(key)?.items.delete(field);
		}
		if (!items?.size) forget(key);
	}
	getBus()
		.keys()
		?.hashDelete(key, fields)
		.catch((err: unknown) => logger.debug({ err }, "[drafts] not cleared"));
}

/** The latest drafts of a reply. */
export async function readDrafts(turn: DraftTurn): Promise<StoredDraft[]> {
	const key = replyKey(turn);
	let values: string[];
	const keys = getBus().keys();
	if (keys) {
		try {
			values = Object.values(await keys.hashGetAll(key));
		} catch (err) {
			logger.debug({ err }, "[drafts] not read");
			return [];
		}
	} else {
		const reply = local.get(key);
		values = reply && reply.expiresAt > Date.now() ? [...reply.items.values()] : [];
	}
	return values.map((value) => JSON.parse(value) as StoredDraft);
}
