/**
 * Follow a turn's event log: replay what is after a number, then tail until the turn is over. The
 * loop both reply streams share; what each sends is its own.
 */
import type { ObjectId } from "mongodb";
import { createGapTracker, isTurnAlive, turnEventsAfter } from "#lib/server/generation/turnLog.ts";
import { logger } from "#lib/server/logger.ts";
import { doorbellWaiter, pollInterval } from "#lib/server/bus/index.ts";
import { turnChannel } from "#lib/server/bus/channels.ts";
import type { SseWriter } from "#lib/server/sse.ts";
import type { GenerationEvent } from "#lib/types/Generation.ts";

// Cap the connection so it churns rather than ageing behind a proxy; the client reconnects.
export const MAX_LIFETIME_MS = 5 * 60_000;
const REPLAY_BATCH = 500;
// How long a sequence gap may hold the drain before it is treated as a
// permanent hole and skipped (see createGapTracker) — generous against insert
// reordering (~40 polls), tiny against a turn that runs for an hour.
const GAP_TOLERANCE_MS = 10_000;

export interface TurnTailHandlers {
	event(event: GenerationEvent): void | Promise<void>;
	/** After the events of one read of the log, for a reader that gathers them. */
	batch?(): void | Promise<void>;
	/** After each read of the log that found no gap, `seq` being the last number passed on. */
	caughtUp?(seq: number): void | Promise<void>;
	/** The turn is over and everything has been passed on. */
	end(status: string): void | Promise<void>;
}

/**
 * Returns without calling `end` when the reader went away or something transient failed: the
 * stream then just closes, which tells the client to reconnect from its last number.
 */
export async function tailTurn(
	sse: SseWriter,
	conversationId: ObjectId,
	messageId: string,
	after: number,
	handlers: TurnTailHandlers
): Promise<void> {
	let cursor = after;
	const gap = createGapTracker(GAP_TOLERANCE_MS);
	const drain = async (): Promise<number> => {
		let emitted = 0;
		for (;;) {
			// A reader that went away must not keep paging through a long replay.
			if (sse.closed) return emitted;
			const batch = await turnEventsAfter(conversationId, messageId, cursor, REPLAY_BATCH);
			let sawGap = false;
			for (const e of batch) {
				// An unordered multi-document insert is not atomically visible.
				// Do not advance past a sequence that may appear on the next poll,
				// or it can never be emitted to this connection...
				if (e.seq !== cursor + 1) {
					if (!gap.blockedAt(e.seq)) {
						sawGap = true;
						break;
					}
					// ...unless the gap outlived any reordering: that is a hole (a
					// failed insert), and a reader holding on it starves forever —
					// the turn looks dead to its subscriber while the producer runs
					// on. The holed events are lost either way; skip and live.
					logger.warn(
						{
							conversationId: conversationId.toString(),
							messageId,
							from: cursor + 1,
							to: e.seq - 1,
						},
						"[stream] skipping a permanent hole in the turn event log"
					);
					cursor = e.seq - 1;
				}
				const sent = handlers.event(e);
				if (sent) await sent;
				cursor = e.seq;
				emitted++;
				gap.advanced();
			}
			const gathered = handlers.batch?.();
			if (gathered) await gathered;
			if (sawGap) break;
			if (batch.length < REPLAY_BATCH) {
				const done = handlers.caughtUp?.(cursor);
				if (done) await done;
				break;
			}
			// A long replay must not keep other requests waiting.
			await new Promise((resolve) => setImmediate(resolve));
		}
		return emitted;
	};

	// Rung by every append and by the turn's end (the writer, any process).
	const bell = doorbellWaiter(turnChannel(conversationId, messageId), sse);

	try {
		await drain();

		while (!sse.closed) {
			const { alive, status } = await isTurnAlive(conversationId, messageId);

			if (!alive) {
				// finish() appends its last events before flipping status, so a terminal
				// read means they are all on disk — drain once more before ending.
				await drain();
				const ended = handlers.end(status);
				if (ended) await ended;
				return;
			}

			// Valkey down or unset: poll the log this often. With Valkey up, an append rings a
			// doorbell and this is only the safety poll (see POLL_MS.turnTail).
			await bell.wait(() => pollInterval("turnTail"));
			if (sse.closed) break;
			const emitted = await drain();
			if (emitted === 0) sse.heartbeat();
		}
	} catch (err) {
		// Transient — fall through to a plain close so the client reconnects.
		logger.debug({ err }, "[stream] turn tail stopped");
	}
}
