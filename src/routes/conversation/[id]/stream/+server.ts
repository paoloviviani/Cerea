import type { RequestHandler } from "./$types";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { latestTurnGeneration } from "#lib/server/generation/turnLog.ts";
import { sseResponse } from "#lib/server/sse.ts";
import { MAX_LIFETIME_MS, tailTurn } from "#lib/server/generation/turnTail.ts";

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
			const sendEnd = (status: string) => sse.send("end", { status });

			if (!messageId || !(await latestTurnGeneration(convId, messageId))) {
				sendEnd("gone");
				return;
			}
			// No `end` on a plain close: it tells EventSource to reconnect with its Last-Event-ID.
			await tailTurn(sse, convId, messageId, initialFromSeq, {
				event: (e) => sse.send("update", e.event, e.seq),
				end: sendEnd,
			});
		},
		{ lifetimeMs: MAX_LIFETIME_MS }
	);
};
