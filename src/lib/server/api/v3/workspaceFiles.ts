/**
 * What only `/api/v3` needs for the files of a workspace: the proof of a picture's type, the
 * uploads it has started, and the stream of file changes.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { UPLOAD_CHUNK_BYTES } from "#lib/constants/transfer.ts";
import { codeFilesEnabled } from "#lib/server/codeEnabled.ts";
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
import { mayStillFollow } from "./agentAccess.ts";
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
	/** The one commit under way or done: every finish waits for it, so only one is ever sent. */
	finishing?: Promise<FileEntry>;
	/** A commit's answer was lost: the file may be in place. */
	unanswered?: boolean;
	until: number;
}

const UPLOAD_KEPT_MS = 15 * 60_000;
const uploads = new Map<string, Upload>();
const keyOf = (deviceId: string, uploadId: string) => `${deviceId}/${uploadId}`;

export function trackUpload(deviceId: string, uploadId: string, workspaceId: string, path: string) {
	const now = Date.now();
	for (const [key, upload] of uploads) if (upload.until < now) uploads.delete(key);
	uploads.set(keyOf(deviceId, uploadId), { workspaceId, path, until: now + UPLOAD_KEPT_MS });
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

const forgetUpload = (deviceId: string, uploadId: string) =>
	void uploads.delete(keyOf(deviceId, uploadId));

/** A commit that was sent cannot be taken back, nor the file added to. */
function refuseIfFinishing(upload: Upload) {
	if (upload.finishing) {
		throw new ApiProblem("conflict", "This upload is being finished, or is finished.");
	}
}

/**
 * The commit's answer, sent by the first call and shared with the others. It is not tied to that
 * caller's request, so it is kept even when their connection goes.
 */
export function finishUpload(
	deviceId: string,
	uploadId: string,
	upload: Upload,
	commit: () => Promise<{ entry: FileEntry }>
): Promise<FileEntry> {
	upload.finishing ??= callOp(async () => {
		try {
			return (await commit()).entry;
		} catch (err) {
			// The computer refused and dropped it; with no answer it may still hold it, or have finished.
			if (err instanceof OpError && err.code !== "unavailable") {
				forgetUpload(deviceId, uploadId);
			} else {
				upload.finishing = undefined;
				if (err instanceof OpError && err.details?.linkLost) upload.unanswered = true;
			}
			throw err;
		}
	});
	return upload.finishing;
}

/** Drops an upload that is not finished. */
export async function cancelUpload(
	deviceId: string,
	uploadId: string,
	upload: Upload,
	abort: () => Promise<unknown>
): Promise<void> {
	refuseIfFinishing(upload);
	if (upload.unanswered) {
		throw new ApiProblem(
			"conflict",
			"The computer did not answer a finish, so the file may be in place. Finish again, or look at the file."
		);
	}
	// Gone before the computer is asked, so that no finish overtakes the cancel.
	forgetUpload(deviceId, uploadId);
	try {
		await abort();
	} catch (err) {
		uploads.set(keyOf(deviceId, uploadId), upload);
		throw err;
	}
}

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

/** An older galopin says it only in words. */
const WRONG_OFFSET = /chunk offset \d+, expected (\d+)/;

/** What the computer holds, when it refused a piece that does not start where its file ends. */
function heldBytes(err: OpError): number | undefined {
	if (typeof err.details?.received === "number") return err.details.received;
	const said = WRONG_OFFSET.exec(err.message)?.[1];
	return said === undefined ? undefined : Number(said);
}

/** Sends a piece and returns how many bytes the computer now holds. */
export async function sendPiece(
	link: MachineLink,
	deviceId: string,
	uploadId: string,
	upload: Upload,
	offset: number,
	bytes: Buffer
): Promise<number> {
	refuseIfFinishing(upload);
	return callOp(async () => {
		try {
			const { received } = await link.filesUploadChunk({
				uploadId,
				offset,
				content: bytes.toString("base64"),
			});
			return received;
		} catch (err) {
			if (!(err instanceof OpError)) throw err;
			// A finish sent meanwhile is why the computer no longer has it.
			if (err.code === "not_found" && !upload.finishing) forgetUpload(deviceId, uploadId);
			const received = err.code === "invalid" ? heldBytes(err) : undefined;
			if (received === undefined) throw err;
			throw new ApiProblem("conflict", "The computer holds another number of bytes.", {
				details: { received },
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
		if (!codeFilesEnabled() || !(await mayStillFollow(event, deviceId))) return false;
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
		{
			lifetimeMs: watchTimings.lifetimeMs,
			cacheControl: "no-store, no-transform",
			closeOnReturn: false,
		}
	);
}
