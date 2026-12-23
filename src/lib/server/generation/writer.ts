import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { setStorable } from "#lib/server/conversation/dollarKeys.ts";
import { logger } from "#lib/server/logger.ts";
import { ringLive, ringTurn, ringTurnState } from "#lib/server/bus/channels.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";
import type { GenerationEvent, GenerationStatus } from "#lib/types/Generation.ts";
import type { User } from "#lib/types/User.ts";
import {
	MessageUpdateStatus,
	MessageUpdateType,
	MessageReasoningUpdateType,
	type MessageUpdate,
	type MessageStreamUpdate,
	type MessageReasoningStreamUpdate,
} from "#lib/types/MessageUpdate.ts";
import { registerActiveRun, unregisterActiveRun } from "./finalize";
import { chatTurnFinished, safely } from "#lib/server/push/watch.ts";
import { appConfig } from "#lib/server/appConfig.ts";

// Text and reasoning are the only per-token streams; both carry a `token`.
function isStreamToken(e: MessageUpdate): e is MessageStreamUpdate | MessageReasoningStreamUpdate {
	return (
		e.type === MessageUpdateType.Stream ||
		(e.type === MessageUpdateType.Reasoning && e.subtype === MessageReasoningUpdateType.Stream)
	);
}

// If `event` continues the same stream as `tail`, return the two concatenated into
// one event; otherwise null. Coalescing consecutive tokens keeps the event log compact
// (one event per burst, not per token) so replay stays cheap. Text and reasoning never
// merge into each other — they render on separate channels.
export function mergedStreamToken(
	tail: MessageUpdate | undefined,
	event: MessageUpdate
): MessageStreamUpdate | MessageReasoningStreamUpdate | null {
	if (!tail || !isStreamToken(tail) || !isStreamToken(event) || tail.type !== event.type) {
		return null;
	}
	return { ...tail, token: tail.token + event.token };
}

const FLUSH_INTERVAL_MS = 200;
const MATERIALIZE_MS = 3_000;

// Must stay well below the reaper's stale threshold (see reaper.ts), or a live run
// gets reaped between beats. Configurable only so tests can scale both down together.
export function heartbeatMs(): number {
	const raw = appConfig.GENERATION_HEARTBEAT_MS;
	if (raw) {
		const parsed = parseInt(raw, 10);
		if (!isNaN(parsed) && parsed > 0) return parsed;
	}
	return 10_000;
}

export interface GenerationSnapshot {
	content: string;
	reasoning?: string;
	files?: Message["files"];
	routerMetadata?: Message["routerMetadata"];
	stats?: Message["stats"];
	/** Compressed for storage (keepalives dropped, stream tokens → length markers). */
	updates?: MessageUpdate[];
}

export interface GenerationWriter {
	/** Fire-and-forget: never throws, never awaited on the hot path. */
	push(event: MessageUpdate): void;
	/**
	 * A caller writing the message out by some other route must read this
	 * synchronously alongside the content it is about to persist, or the two
	 * disagree and a reader replays text it already has — see `materialize`.
	 * Capturing the cursor seals its pending tail so later tokens cannot extend
	 * an event the persisted snapshot claims to cover.
	 */
	currentSeq(): number;
	/**
	 * Whether a newer generation has taken this turn over. An overtaken run must
	 * not write the event log or the message: its sequence numbers collide with
	 * the newer producer's and its snapshot predates the newer producer's end.
	 */
	isSuperseded(): Promise<boolean>;
	finish(outcome: { status: GenerationStatus; error?: string }): Promise<void>;
	/** Writes the events pushed so far before it resolves; throws when it cannot. */
	commit(): Promise<void>;
	/** Lets go of a run that will not run: nothing more is written once this has resolved. */
	discard(): Promise<void>;
}

export interface CreateGenerationWriterParams {
	generationId: string;
	conversationId: Conversation["_id"];
	messageId: Message["id"];
	userId?: User["_id"];
	sessionId?: string;
	/**
	 * Floor for the turn-continued sequence, normally the message's persisted
	 * `materializedSeq`. Covers turns whose earlier events predate turn-scoped
	 * logging (they can't be found by the max-seq read), so a resumed producer
	 * still numbers past every cursor a client can hold.
	 */
	continueFromSeq?: number;
	/** The length of the message's content as this run begins. */
	initialContentLength?: number;
	/** When the run's id was made, if it was before now: what decides which of two runs is newer. */
	startedAt?: Date;
	/** Save into the message only while it carries this run's id. */
	ownMessageOnly?: boolean;
	/** Throw when the run cannot be registered, instead of going on without a log. */
	required?: boolean;
	/** Read synchronously at materialisation time so the snapshot and the seq it is stamped with describe the same instant. */
	snapshot: () => GenerationSnapshot;
}

/** Returned only when a run fails to register, so callers never branch on a null writer. */
const NOOP_WRITER: GenerationWriter = {
	push: () => {},
	currentSeq: () => 0,
	isSuperseded: async () => false,
	finish: async () => {},
	commit: async () => {},
	discard: async () => {},
};

export async function createGenerationWriter(
	params: CreateGenerationWriterParams
): Promise<GenerationWriter> {
	const { generationId, conversationId, messageId, userId, sessionId, continueFromSeq, snapshot } =
		params;
	const { initialContentLength } = params;
	const now = new Date();
	// What decides which of two runs is newer. It may be well before `now`, and a heartbeat that
	// old would have the reaper stop the run.
	const startedAt = params.startedAt ?? now;

	// The event log is turn-scoped: a resumed producer continues the sequence
	// where the durable log ends, so a subscriber's (messageId, fromSeq) cursor
	// stays meaningful across every producer the turn ever has. Reading the max
	// here is race-free because the parked-call lease guarantees one writer per
	// turn at a time.
	let baseSeq = continueFromSeq ?? 0;
	try {
		const lastEvent = await collections.generationEvents
			.find({ conversationId, messageId }, { projection: { seq: 1 } })
			.sort({ seq: -1 })
			.limit(1)
			.next();
		if (lastEvent && lastEvent.seq > baseSeq) baseSeq = lastEvent.seq;
	} catch (err) {
		logger.error({ err, generationId }, "[generation] failed to read turn max seq");
	}

	try {
		await collections.generations.insertOne({
			_id: new ObjectId(),
			generationId,
			conversationId,
			messageId,
			...(userId ? { userId: await writeOwnerKey(userId) } : {}),
			...(sessionId ? { sessionId } : {}),
			...(initialContentLength !== undefined ? { initialContentLength } : {}),
			status: "running",
			seq: 0,
			lastHeartbeatAt: now,
			startedAt,
			createdAt: now,
			updatedAt: now,
		});
	} catch (err) {
		// A run that cannot register must not take the generation down with it —
		// the caller still streams and still persists the old way. currentSeq
		// reports the turn's floor, not 0: callers persist it as the reattach
		// cursor, and regressing a resumed turn's cursor would replay history.
		if (params.required) throw err;
		logger.error({ err, generationId }, "[generation] failed to register run; events disabled");
		return { ...NOOP_WRITER, currentSeq: () => baseSeq };
	}

	registerActiveRun(generationId, { conversationId, messageId });
	ringLive({ userId, sessionId });

	// Once a newer generation exists for the turn this writer is overtaken for
	// good (generations only move forward), so the answer is cached.
	let superseded = false;
	const checkSuperseded = async (): Promise<boolean> => {
		if (superseded) return true;
		try {
			const newer = await collections.generations.countDocuments({
				conversationId,
				messageId,
				generationId: { $ne: generationId },
				startedAt: { $gt: startedAt },
			});
			if (newer > 0) {
				superseded = true;
				logger.warn({ generationId, messageId }, "[generation] run superseded by a newer one");
			}
		} catch (err) {
			logger.error({ err, generationId }, "[generation] failed to check supersession");
		}
		return superseded;
	};

	let seq = baseSeq;
	let pending: GenerationEvent[] = [];
	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	let finished = false;
	/** A token was written: the first is not held back, or followers would start late. */
	let answering = false;
	// Serialises every write so events can never land out of order.
	let chain: Promise<void> = Promise.resolve();

	const enqueue = (work: () => Promise<void>): Promise<void> => {
		chain = chain.then(work).catch((err) => {
			logger.error({ err, generationId }, "[generation] write failed");
		});
		return chain;
	};

	const nextEvent = (event: MessageUpdate): GenerationEvent => ({
		_id: new ObjectId(),
		generationId,
		conversationId,
		messageId,
		seq: ++seq,
		event,
		createdAt: new Date(),
	});

	const flush = (): Promise<void> => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		if (pending.length === 0) return chain;
		const batch = pending;
		pending = [];
		return enqueue(async () => {
			if (await checkSuperseded()) return;
			await collections.generationEvents.insertMany(batch, { ordered: false });
			// After the insert: a tail that wakes finds the events.
			ringTurn(conversationId, messageId);
		});
	};

	const scheduleFlush = (delayMs: number) => {
		if (flushTimer || finished) return;
		flushTimer = setTimeout(() => {
			flushTimer = undefined;
			void flush();
		}, delayMs);
	};

	const materialize = (): Promise<void> => {
		// Snapshot and sequence must be captured in the same synchronous block: an
		// await here would let more tokens land in `content` while `seq` stayed put,
		// and a reader resuming from that seq would replay text it already had.
		const at = seq;
		const snap = snapshot();
		const flushed = flush();
		return enqueue(async () => {
			await flushed;
			if (await checkSuperseded()) return;
			// Persist every field the seq covers, not just content/reasoning: materializedSeq
			// is the reattach cursor, so any tool/file/router event at or below it that is not
			// written here would be skipped by a resuming reader and lost if the run dies before
			// the final full save.
			await setStorable(
				{
					"messages.$.content": snap.content,
					...(snap.reasoning !== undefined ? { "messages.$.reasoning": snap.reasoning } : {}),
					...(snap.files !== undefined ? { "messages.$.files": snap.files } : {}),
					...(snap.routerMetadata !== undefined
						? { "messages.$.routerMetadata": snap.routerMetadata }
						: {}),
					...(snap.stats !== undefined ? { "messages.$.stats": snap.stats } : {}),
					...(snap.updates !== undefined ? { "messages.$.updates": snap.updates } : {}),
					"messages.$.materializedSeq": at,
					"messages.$.updatedAt": new Date(),
					updatedAt: new Date(),
				},
				(fields) =>
					collections.conversations.updateOne(
						params.ownMessageOnly
							? { _id: conversationId, messages: { $elemMatch: { id: messageId, generationId } } }
							: { _id: conversationId, "messages.id": messageId },
						{ $set: fields }
					)
			);
		});
	};

	const heartbeatTimer = setInterval(() => {
		void enqueue(async () => {
			await collections.generations.updateOne(
				{ generationId },
				{ $set: { lastHeartbeatAt: new Date(), seq, updatedAt: new Date() } }
			);
		});
	}, heartbeatMs());
	heartbeatTimer.unref?.();

	const materializeTimer = setInterval(() => {
		void materialize();
	}, MATERIALIZE_MS);
	materializeTimer.unref?.();

	/** Stops the timers and takes the run off this process's list. */
	const letGo = () => {
		finished = true;
		unregisterActiveRun(generationId);
		clearInterval(heartbeatTimer);
		clearInterval(materializeTimer);
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
	};

	return {
		discard() {
			letGo();
			pending = [];
			return chain;
		},

		async commit() {
			if (flushTimer) {
				clearTimeout(flushTimer);
				flushTimer = undefined;
			}
			const batch = pending;
			pending = [];
			if (batch.length === 0) return;
			const written = chain.then(async () => {
				await collections.generationEvents.insertMany(batch, { ordered: false });
				ringTurn(conversationId, messageId);
			});
			chain = written.catch(() => {});
			await written;
		},

		currentSeq: () => {
			const at = seq;
			// `flush` synchronously moves pending events out of the coalescing buffer
			// before it queues the database write. A subsequent token therefore gets
			// a new sequence rather than changing an event covered by `at`.
			void flush();
			return at;
		},

		isSuperseded: checkSuperseded,

		push(event: MessageUpdate) {
			if (finished || superseded) return;
			// Dropped, not logged: the heartbeat is the durable liveness signal, and at
			// one keepalive per 100ms these would dominate the collection for no reader.
			if (
				event.type === MessageUpdateType.Status &&
				event.status === MessageUpdateStatus.KeepAlive
			) {
				return;
			}
			// An ask opened or closed: the owner's feeds look now, not at their next poll.
			if (event.type === MessageUpdateType.Elicitation) ringLive({ userId, sessionId });

			// Buffer every event and flush on a timer. Consecutive same-kind stream
			// tokens coalesce; everything else keeps its own event. Pacing writes by the
			// clock rather than per event means no update type — text, reasoning, or some
			// future high-frequency one — can reintroduce per-event write amplification
			// just by joining the pipeline. Order is preserved regardless of flush timing:
			// `seq` is assigned here, and `materialize()` drains pending before it advances
			// `materializedSeq`, so a reader never resumes past an unwritten event.
			const last = pending.at(-1);
			const merged = mergedStreamToken(last?.event, event);
			if (last && merged) {
				last.event = merged;
			} else {
				pending.push(nextEvent(event));
			}
			if (!answering && isStreamToken(event) && event.token) {
				answering = true;
				void flush();
			} else {
				scheduleFlush(FLUSH_INTERVAL_MS);
			}
		},

		async finish({ status, error }) {
			if (finished) return;
			letGo();

			await materialize().catch(() => {});
			await enqueue(async () => {
				const endedAt = new Date();
				await collections.generations.updateOne(
					{ generationId },
					{
						$set: {
							status,
							seq,
							endedAt,
							lastHeartbeatAt: endedAt,
							updatedAt: endedAt,
							...(error ? { error } : {}),
						},
					}
				);
			});
			// A tail waiting on this turn sees it end; the liveness feeds see the generation go.
			ringTurnState(conversationId, messageId, { userId, sessionId });
			// After the write, so a person who taps the notification finds the
			// finished answer. Chat only; a person with the tab open is not told
			// (the service worker checks).
			safely(() =>
				chatTurnFinished({
					userId,
					conversationId,
					startedAt: startedAt.getTime(),
					status,
				})
			);
		},
	};
}
