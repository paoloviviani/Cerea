import type { RequestHandler } from "./$types";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { sseResponse } from "#lib/server/sse.ts";
import { doorbellWaiter, pollInterval } from "#lib/server/bus/index.ts";
import { liveChannelsFor } from "#lib/server/bus/channels.ts";
import { waitingStatesOf } from "#lib/server/generation/waitingMessages.ts";

/**
 * Cross-conversation liveness feed. Reports the user's own running generations —
 * plus turns parked on the wait or ask tools — so the sidebar can show each
 * conversation's status and toast when a background one finishes, without a
 * per-conversation stream for each.
 *
 * Scoped by `authCondition` against the denormalised user/session on `generations`
 * and `turnStates` (no join). SSE: `event: sync {running, ended, parked}` each
 * tick; `event: idle` when the user has no running generations AND no parked
 * turns, after which the client closes rather than reconnecting (a plain
 * lifetime-cap close, by contrast, means reconnect). A parked turn therefore
 * holds the feed open: its resume happens server-side with no client action, so
 * only a live feed can ever report it.
 */
// Valkey down or unset: sweep every 2 s; with it up a doorbell wakes the sweep and 10 s is the safety poll.
const MAX_LIFETIME_MS = 5 * 60_000;
// Release the connection once nothing has been running for this long; the client reopens on the next run.
// Measured in time, not ticks: with a doorbell the ticks come at no fixed pace.
const IDLE_MS_BEFORE_CLOSE = 4_000;
// Doorbells may not drive sweeps closer together than this (a burst of rings is one sweep).
const MIN_TICK_GAP_MS = 1_000;
// How long a failed turn keeps its sidebar flag (the state doc itself lives a week).
const FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;

export const GET: RequestHandler = async ({ locals, request, url }) => {
	let auth: ReturnType<typeof ownerCondition>;
	try {
		auth = ownerCondition(locals);
	} catch {
		return new Response("Unauthorized", { status: 401 });
	}

	return sseResponse(
		request.signal,
		async (sse) => {
			// generationIds seen running on the previous tick, to detect endings.
			let prevRunning = new Set<string>();
			// When nothing started running (and nothing is parked): the idle close is measured from here.
			let idleSince: number | null = null;
			const owner = locals.user ? { userId: locals.user._id } : { sessionId: locals.sessionId };

			// A client that looks in on the chat it shows (see GenerationLiveWatcher) names it with
			// `conv`; each sync then says which message the conversation's latest turn answers in, so
			// a short turn the server ran on its own (begun and ended between two looks) is still seen.
			const watchedRaw = url.searchParams.get("conv");
			const watched = watchedRaw && ObjectId.isValid(watchedRaw) ? new ObjectId(watchedRaw) : null;

			const titlesFor = async (ids: ObjectId[]) => {
				const map = new Map<string, string>();
				if (ids.length === 0) return map;
				const convs = await collections.conversations
					.find({ _id: { $in: ids } }, { projection: { title: 1 } })
					.toArray();
				for (const c of convs) map.set(c._id.toString(), c.title ?? "");
				return map;
			};

			// One sweep. Returns false when the user has been idle long enough to close.
			const tick = async (): Promise<boolean> => {
				const running = await collections.generations
					.find(
						{ status: "running", ...auth },
						{ projection: { generationId: 1, conversationId: 1 } }
					)
					.toArray();

				// Parked turns have no running generation, so they come from the
				// authoritative turn-state docs instead. Only a conversation's LATEST
				// turn counts: a retry runs as a fresh turn document, and reporting an
				// older failed one would flag a conversation that has since recovered.
				// Recent failures ride along so the sidebar can flag a run that died in
				// the background — bounded to a day because the docs themselves live a
				// week (see the TTL), and a week-old failure is history, not a status.
				const turnDocs = await collections.turnStates
					.find(auth, { projection: { conversationId: 1, status: 1, updatedAt: 1, endedAt: 1 } })
					.toArray();
				const latestByConversation = new Map<string, (typeof turnDocs)[number]>();
				for (const turn of turnDocs) {
					const key = turn.conversationId.toString();
					const seen = latestByConversation.get(key);
					if (!seen || turn.updatedAt > seen.updatedAt) latestByConversation.set(key, turn);
				}
				const failedCutoff = Date.now() - FAILED_WINDOW_MS;
				const parked = [...latestByConversation.values()].filter(
					(turn) =>
						turn.status === "waiting" ||
						turn.status === "awaiting_input" ||
						(turn.status === "failed" && (turn.endedAt?.getTime() ?? 0) > failedCutoff)
				);
				const parkedPayload = parked.map((turn) => ({
					conversationId: turn.conversationId.toString(),
					status: turn.status,
					// Failed flags outlive the feed (failed turns don't hold it open), so
					// the client needs the deadline to prune them itself.
					...(turn.status === "failed" && turn.endedAt
						? { expiresAt: turn.endedAt.getTime() + FAILED_WINDOW_MS }
						: {}),
				}));

				const currentIds = new Set(running.map((g) => g.generationId));
				const endedIds = [...prevRunning].filter((id) => !currentIds.has(id));

				const runningTitles = await titlesFor(running.map((g) => g.conversationId));
				const runningPayload = running.map((g) => ({
					conversationId: g.conversationId.toString(),
					title: runningTitles.get(g.conversationId.toString()) ?? "",
				}));

				let endedPayload: Array<{ conversationId: string; status: string; title: string }> = [];
				if (endedIds.length > 0) {
					const endedGens = await collections.generations
						.find(
							{ generationId: { $in: endedIds } },
							{ projection: { conversationId: 1, status: 1 } }
						)
						.toArray();
					const endedTitles = await titlesFor(endedGens.map((g) => g.conversationId));
					endedPayload = endedGens.map((g) => ({
						conversationId: g.conversationId.toString(),
						status: g.status,
						title: endedTitles.get(g.conversationId.toString()) ?? "",
					}));
				}

				const latest = watched
					? await collections.generations.findOne(
							{ conversationId: watched, ...auth },
							{ sort: { startedAt: -1 }, projection: { messageId: 1 } }
						)
					: null;

				// The watched chat's waiting messages, so that the page reads them when they change.
				const waiting = watched
					? (await waitingStatesOf({ conversationId: watched, ...auth })).map(
							({ id, state }) => `${id}:${state}`
						)
					: [];

				sse.send("sync", {
					running: runningPayload,
					ended: endedPayload,
					parked: parkedPayload,
					...(watched ? { waiting: { conversationId: watched.toString(), ids: waiting } } : {}),
					...(watched && latest
						? { latest: { conversationId: watched.toString(), messageId: latest.messageId } }
						: {}),
				});
				prevRunning = currentIds;
				// Failed turns are terminal: they never change server-side, so unlike
				// the parked states they must not hold the feed open. The last sync
				// before the idle close already delivered them.
				const liveParked = parked.some((turn) => turn.status !== "failed");
				// A message about to be sent holds it open too, to report the turn it starts.
				const sending = waiting.some((entry) => !entry.endsWith(":held"));
				if (currentIds.size === 0 && !liveParked && !sending) idleSince ??= Date.now();
				else idleSince = null;
				return idleSince === null || Date.now() - idleSince < IDLE_MS_BEFORE_CLOSE;
			};

			const bell = doorbellWaiter(liveChannelsFor(owner), sse);
			try {
				let lastTick = Date.now();
				let alive = await tick();
				while (alive && !sse.closed) {
					// The safety poll, but never past the moment the idle close is due.
					await bell.wait(() => {
						const poll = pollInterval("liveFeed");
						return idleSince === null
							? poll
							: Math.min(poll, Math.max(0, idleSince + IDLE_MS_BEFORE_CLOSE - Date.now()));
					});
					if (sse.closed) break;
					// A doorbell storm is one sweep per gap, not one per ring.
					const wait = lastTick + MIN_TICK_GAP_MS - Date.now();
					if (wait > 0) {
						await new Promise<void>((resolve) => {
							const cancel = sse.timeout(wait, resolve);
							sse.onClose(() => {
								cancel();
								resolve();
							});
						});
						if (sse.closed) break;
					}
					lastTick = Date.now();
					alive = await tick();
				}
				if (!alive) sse.send("idle", {});
			} catch {
				// Transient — fall through to a plain close so the client reconnects.
			}
		},
		{ lifetimeMs: MAX_LIFETIME_MS }
	);
};
