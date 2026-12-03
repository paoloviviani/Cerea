/**
 * The file explorer's live refresh (ADR 0135, PROTOCOL.md §9.3 `files.watch`,
 * §9.5 `files.changed`) as server-sent events.
 *
 * `GET …/workspaces/:id/files-events?device=…&path=a&path=b` (at most 64 paths;
 * a file stands for its folder) holds a 60 s lease on the machine, renews it
 * every 20 s while the browser stays connected, and relays the machine's
 * debounced `files.changed` notices as `event: changed` with `{paths,
 * overflow}`. It ends the lease when the browser goes away, when the machine
 * link drops (the browser reconnects and re-lists), and after 30 minutes.
 *
 * These notices are machine-level and lossy (§9.5): there is no epoch or seq
 * to resume from. A client that reconnects re-lists what it shows, as it
 * does on `event: ready`, which carries the cursor-free "you are now
 * watching" mark. Paths named in a notice are the machine's own, already
 * filtered by its deny list; the machine never announces a redacted file.
 *
 * Same gates as the rest of the explorer: the code feature, the deployment's
 * file switch, the caller's own paired device, the machine's `files` policy,
 * and the machine's `fileWatch` capability. Energy: nothing runs while no
 * browser is connected, and the browser connects only while the panel is
 * visible.
 */

import { error, type RequestHandler } from "@sveltejs/kit";
import {
	MachineLink,
	subscribeDeviceConnection,
	subscribeWorkspaceNotices,
} from "$lib/server/code/machines";
import { getPairedDevice, requireCodeAgents } from "$lib/server/codeDevices";
import { codeFilesEnabled } from "$lib/server/codeEnabled";
import { recordCodeAudit } from "$lib/server/code/audit";
import { freshUntil } from "$lib/server/code/stepUp";
import { logger } from "$lib/server/logger";

const RENEW_EVERY_MS = 20_000;
const MAX_LIFETIME_MS = 30 * 60_000;
const MAX_PATHS = 64;

const WATCH_UNSUPPORTED =
	"galopin on this computer cannot watch files yet: update it to see changes here as they happen.";

export const GET: RequestHandler = async (event) => {
	const { params, locals, url, request } = event;
	await requireCodeAgents(locals);
	if (!codeFilesEnabled()) error(404, "The file explorer is not turned on here.");
	const workspaceId = params.id ?? "";
	if (!/^[A-Za-z0-9_.:~-]+$/.test(workspaceId)) error(400, "Not a valid workspace id.");
	const device = await getPairedDevice(locals, url.searchParams.get("device"));
	const deviceId = device._id.toString();
	if (device.policy?.files === "off") {
		await recordCodeAudit(event, { action: "files.refused", deviceId, workspaceId });
		error(
			403,
			"This machine was enrolled with --no-files: re-enroll without it to browse files here."
		);
	}
	if (device.machine?.capabilities.fileWatch !== true) {
		await recordCodeAudit(event, { action: "files.watch.refused", deviceId, workspaceId });
		error(403, WATCH_UNSUPPORTED);
	}
	const paths = url.searchParams.getAll("path");
	if (paths.length === 0) paths.push(".");
	if (paths.length > MAX_PATHS || paths.some((p) => p.length > 4096)) {
		error(400, `Watch up to ${MAX_PATHS} paths.`);
	}

	const link = new MachineLink(deviceId);
	let watchId: string | undefined;
	try {
		const lease = await link.filesWatch({ workspaceId, paths });
		watchId = lease.watchId;
	} catch (err) {
		// The machine's refusal (forbidden, not_found, too_large, invalid) is the
		// answer; a link that is down is a plain 503 the browser retries.
		const code = (err as { code?: string }).code;
		const message = err instanceof Error ? err.message : "Could not watch files.";
		error(
			code === "forbidden"
				? 403
				: code === "not_found"
					? 404
					: code === "invalid"
						? 400
						: code === "too_large"
							? 429
							: 503,
			message
		);
	}

	const encoder = new TextEncoder();
	const signal = request.signal;
	const stream = new ReadableStream({
		start(controller) {
			let closed = false;
			const enc = (s: string) => {
				try {
					controller.enqueue(encoder.encode(s));
				} catch {
					finish();
				}
			};
			const unsubscribeNotices = subscribeWorkspaceNotices(deviceId, workspaceId, (notice) => {
				if (notice.kind !== "files.changed") return;
				enc(
					`event: changed\ndata: ${JSON.stringify({
						paths: notice.paths,
						overflow: notice.overflow === true,
					})}\n\n`
				);
			});
			const unsubscribeConnection = subscribeDeviceConnection(deviceId, (online) => {
				// The lease died with the link: end, and let the browser reconnect.
				if (!online) finish();
			});
			const renew = setInterval(() => {
				if (closed) return;
				enc(": renew\n\n");
				link.filesWatch({ workspaceId, paths, watchId }).then(
					(lease) => {
						watchId = lease.watchId;
					},
					(err) => {
						logger.debug({ err, deviceId }, "files watch: renewal failed, ending the stream");
						finish();
					}
				);
			}, RENEW_EVERY_MS);
			const lifetime = setTimeout(finish, MAX_LIFETIME_MS);
			const reauth = locals.authTime
				? setTimeout(
						finish,
						Math.min(2 ** 31 - 1, Math.max(0, freshUntil(locals.authTime).getTime() - Date.now()))
					)
				: undefined;
			function finish() {
				if (closed) return;
				closed = true;
				clearInterval(renew);
				clearTimeout(lifetime);
				if (reauth) clearTimeout(reauth);
				signal.removeEventListener("abort", finish);
				unsubscribeNotices();
				unsubscribeConnection();
				if (watchId) void link.filesUnwatch({ watchId }).catch(() => undefined);
				try {
					controller.close();
				} catch {
					// already closed
				}
			}
			signal.addEventListener("abort", finish, { once: true });
			enc(`event: ready\ndata: ${JSON.stringify({ ttlSeconds: 60 })}\n\n`);
		},
	});
	return new Response(stream, {
		headers: {
			"content-type": "text/event-stream",
			"cache-control": "no-store, no-transform",
			"x-accel-buffering": "no",
			connection: "keep-alive",
		},
	});
};
