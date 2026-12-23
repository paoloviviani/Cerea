/**
 * What only `/api/v3` needs for the files of a workspace: the proof of a picture's type, the
 * uploads it has started, and the stream of file changes.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { UPLOAD_CHUNK_BYTES } from "#lib/constants/transfer.ts";
import { codeAgentsAllowedForOwner, codeFilesEnabled } from "#lib/server/codeEnabled.ts";
import { getPairedDevice } from "#lib/server/codeDevices.ts";
import {
	MachineLink,
	subscribeDeviceConnection,
	subscribeWorkspaceNotices,
} from "#lib/server/code/machines.ts";
import { callOp } from "#lib/server/code/panel/errors.ts";
import {
	requireFilesAllowed,
	requireWatchAllowed,
	WATCH_LIFETIME_MS,
	WATCH_RENEW_MS,
	type Computer,
} from "#lib/server/code/panel/files.ts";
import { freshUntil } from "#lib/server/code/stepUp.ts";
import { logger } from "#lib/server/logger.ts";
import { sseResponse } from "#lib/server/sse.ts";
import { padded } from "#lib/server/ssePad.ts";
import { OpError, type FileEntry } from "#lib/types/machineProtocol.ts";
import { ApiProblem } from "./problem.ts";
import { onAccessEnded, takeStreamSlot } from "./streams.ts";

/** The type of a picture, from its first bytes and nothing else: a name proves nothing. */
export function rasterType(bytes: Buffer): string | null {
	const starts = (magic: number[] | string, at = 0) =>
		bytes.subarray(at, at + magic.length).equals(Buffer.from(magic as string));
	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
	if (starts("GIF87a") || starts("GIF89a")) return "image/gif";
	if (starts("RIFF") && starts("WEBP", 8)) return "image/webp";
	return null;
}

// ---- Uploads ----------------------------------------------------------------

/**
 * A computer knows an upload by its id alone, so which workspace it was started in is kept here.
 * In memory is enough: the computer drops its uploads when its link to this process goes. It also
 * drops one idle for 10 minutes; these are forgotten a little later.
 */
interface Upload {
	workspaceId: string;
	/** For the audit row. */
	path: string;
	received: number;
	/** Set once finished, to answer a repeated finish. */
	entry?: FileEntry;
	until: number;
}

const UPLOAD_KEPT_MS = 15 * 60_000;
const uploads = new Map<string, Upload>();
const keyOf = (deviceId: string, uploadId: string) => `${deviceId}/${uploadId}`;

export function trackUpload(deviceId: string, uploadId: string, workspaceId: string, path: string) {
	const now = Date.now();
	for (const [key, upload] of uploads) if (upload.until < now) uploads.delete(key);
	uploads.set(keyOf(deviceId, uploadId), {
		workspaceId,
		path,
		received: 0,
		until: now + UPLOAD_KEPT_MS,
	});
}

/** The upload of this computer and workspace, or a `not_found`. */
export function uploadOf(deviceId: string, uploadId: string, workspaceId: string): Upload {
	const upload = uploads.get(keyOf(deviceId, uploadId));
	if (!upload || upload.workspaceId !== workspaceId || upload.until < Date.now()) {
		throw new ApiProblem("not_found", "There is no such upload. Start it again.");
	}
	upload.until = Date.now() + UPLOAD_KEPT_MS;
	return upload;
}

export const forgetUpload = (deviceId: string, uploadId: string) =>
	void uploads.delete(keyOf(deviceId, uploadId));

/** A piece's bytes, refused as soon as they pass the most one may hold. */
export async function readPiece(request: Request): Promise<Buffer> {
	const tooLarge = () => new ApiProblem("body_too_large", "A piece is at most 8 MiB.");
	if (Number(request.headers.get("content-length") ?? 0) > UPLOAD_CHUNK_BYTES) throw tooLarge();
	const chunks: Uint8Array[] = [];
	let length = 0;
	const reader = request.body?.getReader();
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > UPLOAD_CHUNK_BYTES) {
			await reader.cancel();
			throw tooLarge();
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

/** galopin's words for a piece that does not start where its file ends. */
const WRONG_OFFSET = /chunk offset \d+, expected (\d+)/;

/** Sends a piece and returns how many bytes the computer now holds. */
export async function sendPiece(
	link: MachineLink,
	deviceId: string,
	uploadId: string,
	upload: Upload,
	offset: number,
	bytes: Buffer
): Promise<number> {
	return callOp(async () => {
		try {
			const { received } = await link.filesUploadChunk({
				uploadId,
				offset,
				content: bytes.toString("base64"),
			});
			upload.received = received;
			return received;
		} catch (err) {
			if (!(err instanceof OpError)) throw err;
			if (err.code === "not_found") forgetUpload(deviceId, uploadId);
			const expected = err.code === "invalid" ? WRONG_OFFSET.exec(err.message)?.[1] : undefined;
			if (expected === undefined) throw err;
			upload.received = Number(expected);
			throw new ApiProblem("conflict", "The computer holds another number of bytes.", {
				details: { received: upload.received },
			});
		}
	});
}

// ---- File events ------------------------------------------------------------

/** Changed by specs only. */
export const watchTimings = { renewMs: WATCH_RENEW_MS, lifetimeMs: WATCH_LIFETIME_MS };

export async function fileEventStream(
	event: RequestEvent,
	on: Computer,
	workspaceId: string,
	paths: string[] = ["."]
): Promise<Response> {
	await requireFilesAllowed(on, workspaceId);
	await requireWatchAllowed(on, workspaceId);
	const headers = { "content-type": "text/event-stream", "cache-control": "no-store" };
	// Nothing reads the body of a HEAD: hold nothing for it.
	if (event.request.method === "HEAD") return new Response(null, { headers });

	const { locals } = event;
	const { link, deviceId } = on;
	const release = takeStreamSlot(locals);
	// Watched from before the lease: the lease ends with the link it was asked on.
	let relinked = false;
	let end: () => void = () => (relinked = true);
	const offConnection = subscribeDeviceConnection(deviceId, () => end());
	let watchId: string;
	try {
		watchId = (
			await callOp(async () => {
				try {
					return await link.filesWatch({ workspaceId, paths });
				} catch (err) {
					if (err instanceof OpError && err.code === "too_large") {
						throw new ApiProblem(
							"rate_limited",
							"The computer is watching too many folders. Close a stream first.",
							{ headers: { "retry-after": "10" } }
						);
					}
					throw err;
				}
			})
		).watchId;
	} catch (err) {
		offConnection();
		release();
		throw err;
	}

	/** Whether the user may still follow this computer's files. */
	const stillAllowed = async () => {
		if (!codeFilesEnabled()) return false;
		if (locals.user && !codeAgentsAllowedForOwner(locals.user._id)) return false;
		const device = await getPairedDevice(locals, deviceId);
		return device.policy?.files !== "off";
	};

	return sseResponse(
		event.request.signal,
		(sse) => {
			sse.onClose(release);
			sse.onClose(offConnection);
			sse.onClose(() => void link.filesUnwatch({ watchId }).catch(() => undefined));
			sse.onClose(onAccessEnded(locals, () => sse.close()));
			end = () => sse.close();
			if (relinked) sse.close();
			if (sse.closed) return;
			sse.onClose(
				subscribeWorkspaceNotices(deviceId, workspaceId, (notice) => {
					if (notice.kind !== "files.changed") return;
					sse.send("changed", padded({ paths: notice.paths, overflow: notice.overflow === true }));
				})
			);
			let renewing = false;
			const renew = setInterval(async () => {
				if (renewing || sse.closed) return;
				renewing = true;
				try {
					if (!(await stillAllowed())) return sse.close();
					sse.comment("renew");
					const lease = await link.filesWatch({ workspaceId, paths, watchId });
					watchId = lease.watchId;
					// Closed while asking: the lease just renewed must not outlive the stream.
					if (sse.closed) await link.filesUnwatch({ watchId });
				} catch (err) {
					logger.debug({ err, deviceId }, "files watch: ending the stream");
					sse.close();
				} finally {
					renewing = false;
				}
			}, watchTimings.renewMs);
			sse.onClose(() => clearInterval(renew));
			if (locals.authTime) {
				sse.timeout(freshUntil(locals.authTime).getTime() - Date.now(), sse.close);
			}
			sse.send("ready", padded({}));
		},
		{ lifetimeMs: watchTimings.lifetimeMs, cacheControl: "no-store", closeOnReturn: false }
	);
}
