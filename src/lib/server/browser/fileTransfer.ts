/**
 * Moving a file's bytes between Cerea and a browser runtime in chunks (ADR 0133). Nothing here is
 * model-visible: the bytes cross on the runtime's own channel, one call per chunk, never inside a
 * tool result the model reads or an `act` call a step is built from.
 *
 * Memory: the file is held once on this side. A download is assembled into one buffer of the size
 * the runtime reported (its hash is computed as the chunks arrive, so nothing is read twice); an
 * upload is cut into views of the buffer the conversation's file was read into, one base64 string
 * at a time. The bytes a download holds are counted in a process-wide budget (`byteBudget.ts`) by
 * its caller, from before the buffer exists until the store has written it.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	BrowserRuntimeError,
	FILE_CHUNK_BYTES,
	type BrowserRuntime,
	type DownloadResult,
} from "./contract";

/** A MB as a user reads it (1024 * 1024 bytes), one decimal. */
export function megabytes(bytes: number): string {
	const mb = Math.ceil((bytes / 1024 / 1024) * 10) / 10;
	return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

/** The sentence for a file over this deployment's limit, for a download or an upload alike. */
export function overLimit(bytes: number, limit: number): string {
	return `${megabytes(bytes)} is over this deployment's ${megabytes(limit)} limit`;
}

type Listed = DownloadResult["files"][number];

/**
 * A listed download, pulled whole with `file_read` and checked: its size and sha256 must be what the
 * runtime listed, or nothing is returned (the caller keeps no partial file). `limit` is checked
 * before the first byte is asked for and the buffer is allocated.
 */
export async function pullFile(
	runtime: Pick<BrowserRuntime, "fileRead">,
	file: Listed,
	limit: number,
	signal?: AbortSignal
): Promise<Buffer> {
	if (!file.id || !file.sha256) throw new Error("the browser did not list the file for reading");
	if (file.size > limit) throw new Error(overLimit(file.size, limit));
	const out = Buffer.allocUnsafeSlow(file.size);
	const hash = createHash("sha256");
	let offset = 0;
	// A chunk is never empty before the end, so this ends: a runtime that sent nothing would loop.
	const maxCalls = Math.ceil(file.size / FILE_CHUNK_BYTES) + 2;
	for (let call = 0; offset < file.size || call === 0; call += 1) {
		if (call > maxCalls) throw new Error("the browser sent the file in pieces that do not add up");
		const chunk = await runtime.fileRead(
			{ id: file.id, offset, length: Math.min(FILE_CHUNK_BYTES, Math.max(1, file.size - offset)) },
			signal
		);
		if (chunk.id !== file.id || chunk.offset !== offset) {
			throw new Error("the browser answered for another part of the file");
		}
		const bytes = Buffer.from(chunk.base64, "base64");
		if (offset + bytes.length > file.size) throw new Error("the file is longer than it was listed");
		bytes.copy(out, offset);
		hash.update(bytes);
		offset += bytes.length;
		if (chunk.eof) break;
		if (bytes.length === 0) throw new Error("the browser sent an empty piece of the file");
	}
	if (offset !== file.size) throw new Error("the file is shorter than it was listed");
	if (hash.digest("hex") !== file.sha256) {
		throw new Error("the file did not arrive intact (its sha256 is not the one listed)");
	}
	return out;
}

/** What the runtime is asked to stage: the file the user approved sending. */
export interface UploadFile {
	name: string;
	size: number;
	sha256: string;
	bytes: Buffer;
}

/**
 * An upload staged in the runtime with `file_write`, chunk by chunk. Returns the id the `upload`
 * action names. The runtime hashes as it receives and refuses a file that is not the one described;
 * it is hashed again from its disk right before the page gets it.
 */
export async function pushFile(
	runtime: Pick<BrowserRuntime, "fileWrite">,
	file: UploadFile,
	signal?: AbortSignal
): Promise<string> {
	const id = randomBytes(16).toString("hex");
	let offset = 0;
	let complete = false;
	do {
		const part = file.bytes.subarray(offset, offset + FILE_CHUNK_BYTES);
		let result;
		try {
			result = await runtime.fileWrite(
				{
					id,
					name: file.name,
					size: file.size,
					sha256: file.sha256,
					offset,
					data: part.toString("base64"),
				},
				signal
			);
		} catch (err) {
			if (err instanceof BrowserRuntimeError && /unknown tool/i.test(err.message)) {
				throw new BrowserRuntimeError(
					"The browser on that machine is too old to take a file: update the Cerea desktop app or galopin there.",
					"tool"
				);
			}
			throw err;
		}
		offset += part.length;
		if (result.received !== offset) {
			throw new BrowserRuntimeError("The browser did not receive the file in order.", "protocol");
		}
		complete = result.complete;
	} while (offset < file.bytes.length);
	if (!complete) {
		throw new BrowserRuntimeError("The browser did not take the whole file.", "protocol");
	}
	return id;
}
