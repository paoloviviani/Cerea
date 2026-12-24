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
} from "#lib/server/code/machines.ts";
import { getPairedDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { MAX_FILE_PATH_CHARS, MAX_FILE_WATCHED_PATHS } from "#lib/codeContract.ts";
import {
	requireFilesAllowed,
	requireFilesEnabled,
	requireWatchAllowed,
	WATCH_LIFETIME_MS,
	WATCH_RENEW_MS,
} from "#lib/server/code/panel/files.ts";
import { freshUntil } from "#lib/server/code/stepUp.ts";
import { logger } from "#lib/server/logger.ts";
import { sseResponse } from "#lib/server/sse.ts";

export const GET: RequestHandler = async (event) => {
	const { params, locals, url, request } = event;
	await requireCodeAgents(locals);
	requireFilesEnabled();
	const workspaceId = params.id ?? "";
	if (!/^[A-Za-z0-9_.:~-]+$/.test(workspaceId)) error(400, "Not a valid workspace id.");
	const device = await getPairedDevice(locals, url.searchParams.get("device"));
	const deviceId = device._id.toString();
	const link = new MachineLink(deviceId);
	const on = { event, device, deviceId, link };
	await requireFilesAllowed(on, workspaceId);
	await requireWatchAllowed(on, workspaceId);
	const paths = url.searchParams.getAll("path");
	if (paths.length === 0) paths.push(".");
	if (paths.length > MAX_FILE_WATCHED_PATHS || paths.some((p) => p.length > MAX_FILE_PATH_CHARS)) {
		error(400, `Watch up to ${MAX_FILE_WATCHED_PATHS} paths.`);
	}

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

	return sseResponse(
		request.signal,
		(sse) => {
			const unsubscribeNotices = subscribeWorkspaceNotices(deviceId, workspaceId, (notice) => {
				if (notice.kind !== "files.changed") return;
				sse.send("changed", { paths: notice.paths, overflow: notice.overflow === true });
			});
			const unsubscribeConnection = subscribeDeviceConnection(deviceId, (online) => {
				// The lease died with the link: end, and let the browser reconnect.
				if (!online) sse.close();
			});
			const renew = setInterval(() => {
				if (sse.closed) return;
				sse.comment("renew");
				link.filesWatch({ workspaceId, paths, watchId }).then(
					(lease) => {
						watchId = lease.watchId;
					},
					(err) => {
						logger.debug({ err, deviceId }, "files watch: renewal failed, ending the stream");
						sse.close();
					}
				);
			}, WATCH_RENEW_MS);
			if (locals.authTime) {
				sse.timeout(freshUntil(locals.authTime).getTime() - Date.now(), sse.close);
			}
			sse.onClose(() => {
				clearInterval(renew);
				unsubscribeNotices();
				unsubscribeConnection();
				if (watchId) void link.filesUnwatch({ watchId }).catch(() => undefined);
			});
			sse.send("ready", { ttlSeconds: 60 });
		},
		{
			lifetimeMs: WATCH_LIFETIME_MS,
			cacheControl: "no-store, no-transform",
			closeOnReturn: false,
		}
	);
};
