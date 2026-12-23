/**
 * The agent (session) timeline as server-sent events, for the code panel: the frames of the
 * bridge (`server/code/timelineBridge.ts`, which says how resume and resets work) sent as they
 * are, each an `update` event. Its data is padded (`ssePad.ts`), a subagent's included, so that
 * the size of a frame does not show the length of the text in it.
 */

import { error, type RequestHandler } from "@sveltejs/kit";
import { getPairedDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { openTimeline } from "#lib/server/code/timelineBridge.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { toolImageUrl } from "#lib/server/code/toolImages.ts";
import { sseResponse } from "#lib/server/sse.ts";
import { padded } from "#lib/server/ssePad.ts";

const HEARTBEAT_AFTER_MS = 15_000;
const MAX_LIFETIME_MS = 30 * 60_000;

/** What the stream sends, then closes, when the sign-in behind it lapses:
 * a distinct SSE event, so the client can tell "sign in again" from an
 * ordinary end. */
const REAUTH_PAYLOAD = { code: "reauth_required" };

export const GET: RequestHandler = async ({ params, locals, url, request }) => {
	await requireCodeAgents(locals);
	const sessionId = params.id ?? "";
	if (!/^[A-Za-z0-9_.:~-]+$/.test(sessionId)) error(400, "Not a valid agent id.");
	const device = await getPairedDevice(locals, url.searchParams.get("device"));
	const deviceId = device._id.toString();

	const timeline = await openTimeline({
		locals,
		device,
		deviceId,
		sessionId,
		lastEventId: request.headers.get("last-event-id"),
		// Tool images ride the stream as URLs into the forwarder's attachment
		// route (PROTOCOL.md §7), never as bytes.
		imageUrl: (sha256: string) => toolImageUrl(deviceId, sessionId, sha256),
	}).catch((err: unknown) => {
		if (err instanceof OpError) error(502, "The paired computer could not be reached.");
		throw err;
	});

	return sseResponse(
		request.signal,
		(sse) =>
			timeline(
				sse,
				(frames) => {
					for (const { id, update } of frames) {
						sse.send("update", padded(update, { wellFormed: false }), id ?? undefined);
					}
				},
				() => {
					sse.send("reauth_required", REAUTH_PAYLOAD);
					sse.close();
				}
			),
		{
			lifetimeMs: MAX_LIFETIME_MS,
			idleHeartbeat: { afterMs: HEARTBEAT_AFTER_MS },
		}
	);
};
