import {
	agentEventsEndpoint,
	agentStreamEvents,
	type AgentStreamEvent,
} from "#lib/api/v3/agentTimeline.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { AgentTranscript, agentImageUrl } from "#lib/server/api/v3/serialize/agentTimeline.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { onAccessEnded, takeStreamSlot } from "#lib/server/api/v3/streams.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import { openTimeline, type Frame } from "#lib/server/code/timelineBridge.ts";
import { logger } from "#lib/server/logger.ts";
import { sseResponse } from "#lib/server/sse.ts";
import { padded } from "#lib/server/ssePad.ts";

const MAX_LIFETIME_MS = 30 * 60_000;
/** Sent after this long without a byte, so that with the check's step one comes within 2 s. */
const HEARTBEAT = { afterMs: 1_750, checkEveryMs: 250 };

export const GET = agentRoute(
	agentEventsEndpoint,
	async ({ event, locals, device, deviceId, query: { agentId } }) => {
		const transcript = new AgentTranscript({ sessionId: agentId, web: isWebSession(locals) });
		const imageUrl = agentImageUrl(deviceId, agentId);
		// What the bridge hands over before the stream opens, to be taken in order.
		let seeding = Promise.resolve();
		const release = takeStreamSlot(locals);
		let timeline;
		try {
			timeline = await callOp(() =>
				openTimeline({
					locals,
					device,
					deviceId,
					sessionId: agentId,
					lastEventId: event.request.headers.get("last-event-id"),
					imageUrl,
					resetFirst: true,
					onTranscript: (messages) => transcript.describe(messages),
					onResume: (held, openPart) => {
						seeding = transcript.seed(held, openPart, imageUrl);
					},
				})
			);
			await seeding;
		} catch (err) {
			release();
			throw err;
		}

		return sseResponse(
			event.request.signal,
			async (sse) => {
				sse.onClose(release);
				sse.onClose(onAccessEnded(locals, sse.close));
				const send = ({ event: name, data }: AgentStreamEvent, id?: string) => {
					const parsed = agentStreamEvents[name].parse(data);
					sse.send(name, padded(parsed as object), id);
				};
				// Making messages of frames waits on the database now and then: one group at a time.
				let written = Promise.resolve();
				const write = (frames: Frame[]) => {
					written = written
						.then(async () => {
							if (sse.closed) return;
							const events = await transcript.apply(frames);
							// Only what leaves the client whole up to there has an id: `ready`, the last
							// event made of one of the machine's, and a `reset`, which asks for itself again.
							const ready = events.some((e) => e.event === "ready");
							events.forEach((e, i) => {
								const last = !ready && !transcript.isReplaying && i === events.length - 1;
								const id =
									e.event === "reset"
										? frames[0].id
										: e.event === "ready" || last
											? frames.at(-1)?.id
											: undefined;
								send(e, id ?? undefined);
							});
						})
						.catch((err) => {
							logger.warn({ err, deviceId }, "api_agent_stream_failed");
							sse.close();
						});
				};
				await timeline(sse, write, () => {
					send({ event: "reauth_required", data: { code: "reauth_required" } });
					sse.close();
				});
				await written;
			},
			// By the time since the last byte: a machine's events may publish nothing for long.
			{
				lifetimeMs: MAX_LIFETIME_MS,
				wellFormed: true,
				idleHeartbeat: HEARTBEAT,
			}
		);
	}
);

export const fallback = apiMethodNotAllowed;
