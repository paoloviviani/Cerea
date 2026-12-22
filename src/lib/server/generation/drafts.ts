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
 */
import type { ObjectId } from "mongodb";
import { getBus } from "#lib/server/bus/index.ts";
import { draftChannel } from "#lib/server/bus/channels.ts";
import { logger } from "#lib/server/logger.ts";
import {
	MessageUpdateType,
	type MessageArtifactDraftUpdate,
	type MessageToolDraftUpdate,
} from "#lib/types/MessageUpdate.ts";

export const DRAFT_TTL_MS = 60_000;
/** At most one write of one item in this long; the latest of what arrived meanwhile follows. */
export const DRAFT_INTERVAL_MS = 250;
/** Of an artifact's text, in bytes of UTF-8. */
export const MAX_DRAFT_BYTES = 256 * 1024;
export const MAX_DRAFTS_PER_REPLY = 16;
const MAX_NAME_CHARS = 500;
/** Replies this process holds drafts of without Valkey. */
const MAX_LOCAL_REPLIES = 500;

export type DraftEvent = MessageArtifactDraftUpdate | MessageToolDraftUpdate;
export type StoredDraft = DraftEvent & { truncated?: true };

export interface DraftTurn {
	conversationId: ObjectId;
	messageId: string;
}

const replyKey = ({ conversationId, messageId }: DraftTurn) =>
	`cerea:draft:${conversationId.toString()}:${messageId}`;
const fieldOf = (draft: DraftEvent) => `${draft.type}:${draft.toolCallId}`;

const local = new Map<string, { items: Map<string, string>; expiresAt: number }>();

interface Pace {
	at: number;
	waiting?: StoredDraft;
	timer?: ReturnType<typeof setTimeout>;
}
/** Per reply, per item. */
const paces = new Map<string, Map<string, Pace>>();

function cut(text: string | undefined): string | undefined {
	return text && text.length > MAX_NAME_CHARS ? text.slice(0, MAX_NAME_CHARS) : text;
}

function bounded(draft: DraftEvent): StoredDraft {
	if (draft.type === MessageUpdateType.ToolDraft) {
		return { ...draft, name: cut(draft.name) ?? "" };
	}
	const base = {
		...draft,
		...(draft.identifier ? { identifier: cut(draft.identifier) } : {}),
		...(draft.title ? { title: cut(draft.title) } : {}),
		...(draft.command ? { command: cut(draft.command) } : {}),
		...(draft.artifactType ? { artifactType: cut(draft.artifactType) } : {}),
	};
	const bytes = Buffer.from(draft.content);
	if (bytes.length <= MAX_DRAFT_BYTES) return base;
	// Cut between characters: a continuation byte is 10xxxxxx.
	let end = MAX_DRAFT_BYTES;
	while ((bytes[end] & 0xc0) === 0x80) end--;
	return { ...base, content: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

function sweepLocal(now: number) {
	for (const [key, reply] of local) {
		if (reply.expiresAt > now && local.size <= MAX_LOCAL_REPLIES) break;
		local.delete(key);
		paces.delete(key);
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

export function publishDraft(turn: DraftTurn, event: DraftEvent): void {
	const key = replyKey(turn);
	const field = fieldOf(event);
	const items = paces.get(key) ?? new Map<string, Pace>();
	const known = items.get(field);
	if (!known && items.size >= MAX_DRAFTS_PER_REPLY) return;
	paces.set(key, items);
	const pace = known ?? { at: 0 };
	items.set(field, pace);

	const draft = bounded(event);
	const wait = pace.at + DRAFT_INTERVAL_MS - Date.now();
	if (wait <= 0 && !pace.timer) {
		pace.at = Date.now();
		write(turn, field, draft);
		return;
	}
	pace.waiting = draft;
	if (pace.timer) return;
	pace.timer = setTimeout(() => {
		pace.timer = undefined;
		const next = pace.waiting;
		pace.waiting = undefined;
		if (!next) return;
		pace.at = Date.now();
		write(turn, field, next);
	}, wait);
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
	const items = paces.get(key);
	for (const field of fields ?? [...(items?.keys() ?? [])]) {
		clearTimeout(items?.get(field)?.timer);
		items?.delete(field);
		local.get(key)?.items.delete(field);
	}
	if (!fields || !items?.size) paces.delete(key);
	if (!fields) local.delete(key);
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
