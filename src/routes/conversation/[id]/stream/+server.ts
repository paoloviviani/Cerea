import type { RequestHandler } from "./$types";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import {
	createGapTracker,
	isTurnAlive,
	latestTurnGeneration,
	turnEventsAfter,
} from "#lib/server/generation/turnLog.ts";
import { logger } from "#lib/server/logger.ts";
import { sseResponse } from "#lib/server/sse.ts";
import { doorbellWaiter, pollInterval } from "#lib/server/bus/index.ts";
import { turnChannel } from "#lib/server/bus/channels.ts";

/**
 * Subscribe to a TURN: replay the turn-scoped event log after `fromSeq`, then
 * tail until the turn is over. Owns no generation — the log is keyed by the
 * assistant message, and a resumed producer continues the same sequence, so
 * the subscription survives park/resume cycles without the client ever
 * learning a new identity. Works from any tab, device, or pod.
 *
 * SSE: `event: update` carries a MessageUpdate tagged `id: <seq>`, so
 * EventSource resumes via Last-Event-ID on reconnect; `event: end {status}` is
 * terminal and the client closes; a plain close (lifetime cap / transient)
 * means reconnect — lossless by construction, the cursor is turn-scoped.
 */
// Valkey down or unset: poll the log this often. With Valkey up, an append rings a doorbell and
// this is only the safety poll (see POLL_MS.turnTail).
// Cap the connection so it churns rather than ageing behind a proxy; the client reconnects.
const MAX_LIFETIME_MS = 5 * 60_000;
const REPLAY_BATCH = 500;
// How long a sequence gap may hold the drain before it is treated as a
// permanent hole and skipped (see createGapTracker) — generous against insert
// reordering (~40 polls), tiny against a turn that runs for an hour.
const GAP_TOLERANCE_MS = 10_000;

export const GET: RequestHandler = async ({ params, locals, url, request }) => {
	const convId = new ObjectId(z.string().parse(params.id));

	const conv = await collections.conversations.findOne(
		{ _id: convId, ...ownerCondition(locals) },
		{ projection: { _id: 1 } }
	);
	if (!conv) error(404, "Conversation not found");

	// The turn key. A pre-turn-scoped client may still send only a
	// generationId; resolve it to its message so a stale tab keeps working
	// across the deploy boundary.
	let messageId = url.searchParams.get("messageId") ?? undefined;
	if (!messageId) {
		const generationIdParam = url.searchParams.get("generationId");
		if (generationIdParam) {
			const gen = await collections.generations
				.findOne({ generationId: generationIdParam, conversationId: convId })
				.catch(() => null);
			messageId = gen?.messageId;
		}
	}

	// Resent by EventSource on reconnect; wins over the query param.
	const lastEventId = request.headers.get("last-event-id");
	const fromSeqRaw = lastEventId ?? url.searchParams.get("fromSeq") ?? "0";
	const parsedFromSeq = Number.parseInt(fromSeqRaw, 10);
	const initialFromSeq = Number.isFinite(parsedFromSeq) && parsedFromSeq >= 0 ? parsedFromSeq : 0;

	return sseResponse(
		request.signal,
		async (sse) => {
			let cursor = initialFromSeq;

			const sendUpdate = (seq: number, event: unknown) => sse.send("update", event, seq);
			const sendEnd = (status: string) => sse.send("end", { status });

			if (!messageId || !(await latestTurnGeneration(convId, messageId))) {
				sendEnd("gone");
				return;
			}
			const turnMessageId = messageId;

			const gap = createGapTracker(GAP_TOLERANCE_MS);
			const drain = async (): Promise<number> => {
				let emitted = 0;
				for (;;) {
					// A reader that went away must not keep paging through a long replay.
					if (sse.closed) return emitted;
					const batch = await turnEventsAfter(convId, turnMessageId, cursor, REPLAY_BATCH);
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
									conversationId: convId.toString(),
									messageId: turnMessageId,
									from: cursor + 1,
									to: e.seq - 1,
								},
								"[stream] skipping a permanent hole in the turn event log"
							);
							cursor = e.seq - 1;
						}
						sendUpdate(e.seq, e.event);
						cursor = e.seq;
						emitted++;
						gap.advanced();
					}
					if (sawGap || batch.length < REPLAY_BATCH) break;
				}
				return emitted;
			};

			// Rung by every append and by the turn's end (the writer, any process).
			const bell = doorbellWaiter(turnChannel(convId, turnMessageId), sse);

			try {
				await drain();

				while (!sse.closed) {
					const { alive, status } = await isTurnAlive(convId, turnMessageId);

					if (!alive) {
						// finish() appends its last events before flipping status, so a terminal
						// read means they are all on disk — drain once more before ending.
						await drain();
						sendEnd(status);
						return;
					}

					await bell.wait(() => pollInterval("turnTail"));
					if (sse.closed) break;
					const emitted = await drain();
					if (emitted === 0) sse.heartbeat();
				}
			} catch {
				// Transient — fall through to a plain close so the client reconnects.
			}
			// No `end`: a plain close tells EventSource to reconnect with its Last-Event-ID.
		},
		{ lifetimeMs: MAX_LIFETIME_MS }
	);
};
