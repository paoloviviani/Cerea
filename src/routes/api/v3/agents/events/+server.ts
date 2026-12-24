import {
	agentEventsEndpoint,
	agentStreamEvents,
	type AgentStreamEvent,
} from "#lib/api/v3/agentTimeline.ts";
import { followTimings, mayStillFollow } from "#lib/server/api/v3/agentAccess.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { AgentTranscript, agentImageUrl } from "#lib/server/api/v3/serialize/agentTimeline.ts";
import { tolerant } from "#lib/server/api/v3/serialize/tolerant.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { onAccessEnded, takeStreamSlot } from "#lib/server/api/v3/streams.ts";
import { subscribeDeviceConnection } from "#lib/server/code/machines.ts";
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
	async ({ event, locals, device, deviceId, query: { agentId, background } }) => {
		// Nothing reads the body of a HEAD: hold nothing for it.
		if (event.request.method === "HEAD") {
			return new Response(null, {
				headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
			});
		}
		const transcript = new AgentTranscript({ sessionId: agentId, web: isWebSession(locals) });
		const imageUrl = agentImageUrl(deviceId, agentId);
		const release = takeStreamSlot(locals, background === "true" && isWebSession(locals));
		// Watched from before the sync: the stream ends with the link it was opened on.
		let relinked = false;
		let end: () => void = () => (relinked = true);
		const offConnection = subscribeDeviceConnection(deviceId, () => end());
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
					published: true,
					onTranscript: (messages) => transcript.describe(messages),
					onResume: (held, openPart) => transcript.seed(held, openPart, imageUrl),
				})
			);
		} catch (err) {
			offConnection();
			release();
			throw err;
		}

		return sseResponse(
			event.request.signal,
			async (sse) => {
				sse.onClose(release);
				sse.onClose(offConnection);
				sse.onClose(onAccessEnded(locals, sse.close));
				end = () => sse.close();
				if (relinked) sse.close();
				let asking = false;
				const access = setInterval(() => {
					if (asking) return;
					asking = true;
					void mayStillFollow(event, deviceId).then((may) => {
						asking = false;
						if (!may) sse.close();
					});
				}, followTimings.accessMs);
				sse.onClose(() => clearInterval(access));
				let offContract = false;
				const send = ({ event: name, data }: AgentStreamEvent, id?: string) => {
					const schema = agentStreamEvents[name];
					let parsed: object | undefined = schema.safeParse(data).data;
					if (!parsed) {
						// One value the computer got wrong costs that value, not the stream.
						parsed = tolerant(schema, structuredClone(data), `event.${name}`, !offContract);
						offContract = true;
					}
					if (parsed) sse.send(name, padded(parsed), id);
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
