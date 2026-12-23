import { Readable } from "node:stream";
import { error } from "@sveltejs/kit";
import mimeTypes from "mime-types";
import { collections } from "#lib/server/database.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { MessageFile, WithheldByPrivacy } from "#lib/types/Message.ts";

/** The sentence for a refused read of a withheld file (tools, routes). */
export function withheldMessage(withheld: WithheldByPrivacy): string {
	return `This file was withheld by the privacy rule '${withheld.rule}'${withheld.pipeline ? ` (pipeline '${withheld.pipeline}')` : ""}. Its content must not be read, extracted or processed by any means.`;
}

/** What the stored entry says about a privacy withholding, if anything. */
export function withheldOf(
	metadata: Record<string, unknown> | undefined
): WithheldByPrivacy | undefined {
	const rule = metadata?.withheldRule;
	if (typeof rule !== "string") return undefined;
	const pipeline = metadata?.withheldPipeline;
	return { rule, ...(typeof pipeline === "string" ? { pipeline } : {}) };
}

/**
 * One filename can have several entries with different bytes (text is hashed after decoding, so a
 * byte order mark does not count). The first in this order is the one read.
 */
export const STORED_ENTRY_ORDER = { uploadDate: 1, _id: 1 } as const;

/** The stored entry for this owner's file, 404 when there is none and 403 when it is not theirs. */
async function lookup(
	sha256: string,
	convId: Conversation["_id"] | string,
	options?: { allowWithheld?: boolean }
) {
	// A withholding on any entry of the filename refuses.
	const entries = await collections.blobStore.find(
		"files",
		{ filename: `${convId.toString()}-${sha256}` },
		{ sort: STORED_ENTRY_ORDER }
	);
	const file = entries[0];
	if (!file) {
		error(404, "File not found");
	}
	for (const entry of entries) {
		const withheld = withheldOf(entry.metadata);
		if (withheld && !options?.allowWithheld) error(403, withheldMessage(withheld));
	}
	if (file.metadata?.conversation !== convId.toString()) {
		error(403, "You don't have access to this file.");
	}
	// Every reader of stored bytes goes through here: a file a privacy rule
	// withheld is never handed to a tool, a sandbox mount or a re-extraction.
	return file;
}

export async function downloadFile(
	sha256: string,
	convId: Conversation["_id"] | string,
	/**
	 * `raw`: the bytes come back as `bytes` (one Buffer) and `value` is empty. The base64 text is a
	 * second, larger copy a caller that wants the bytes (a file sent to a page, up to 100 MB) does not
	 * need to pay for. The checks are the same.
	 */
	options?: { raw?: boolean }
): Promise<MessageFile & { type: "base64"; bytes?: Buffer }> {
	const file = await lookup(sha256, convId);
	const mime = file.metadata.mime as string;
	const buffer = await collections.blobStore.read("files", file.id);

	if (options?.raw) return { type: "base64", name: file.filename, value: "", mime, bytes: buffer };
	return { type: "base64", name: file.filename, value: buffer.toString("base64"), mime };
}

/**
 * The same lookup and access checks as `downloadFile` (a withheld file, another owner's file and a
 * missing one refuse alike), without reading a byte: what a thumbnail needs to answer a conditional
 * request, and `read` to fetch the bytes once it must make one.
 */
export async function statFile(
	sha256: string,
	convId: Conversation["_id"] | string
): Promise<{ mime: string | undefined; length: number; read: () => Promise<Buffer> }> {
	const file = await lookup(sha256, convId);
	return {
		mime: file.metadata.mime as string | undefined,
		length: file.length,
		read: () => collections.blobStore.read("files", file.id),
	};
}

/** One stored file as a stream, for responses: nothing is collected in memory. */
export interface StoredFileStream {
	stream: Readable;
	name: string;
	mime?: string;
	/** The whole file's size, always. */
	length: number;
	/** Set when only this slice (inclusive) was opened: the response is a 206. */
	range?: { start: number; end: number };
}

/**
 * One `Range: bytes=…` header against a file of `length` bytes: the slice to
 * serve, null for no (or an unusable) header, and a 416 for a range outside the
 * file. Only a single range is served; a list is answered as the whole file.
 */
export function parseRange(
	header: string | null | undefined,
	length: number
): { start: number; end: number } | null {
	const match = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
	if (!match || (match[1] === "" && match[2] === "")) return null;
	let start: number;
	let end: number;
	if (match[1] === "") {
		// The last N bytes.
		const suffix = Number(match[2]);
		if (suffix === 0) error(416, "Range not satisfiable");
		start = Math.max(0, length - suffix);
		end = length - 1;
	} else {
		start = Number(match[1]);
		end = match[2] === "" ? length - 1 : Math.min(Number(match[2]), length - 1);
	}
	if (start >= length || start > end) error(416, "Range not satisfiable");
	return { start, end };
}

/** The same lookup and access checks as `downloadFile`, answering with a stream. */
export async function openFile(
	sha256: string,
	convId: Conversation["_id"] | string,
	rangeHeader?: string | null
): Promise<StoredFileStream> {
	const file = await lookup(sha256, convId);
	const range = parseRange(rangeHeader, file.length);
	return {
		stream: await collections.blobStore.open("files", file.id, range ? { range } : undefined),
		name: file.filename,
		mime: file.metadata.mime as string | undefined,
		length: file.length,
		...(range ? { range } : {}),
	};
}

/**
 * The bytes of a file a privacy rule withheld, for its owner's explicit
 * download and nothing else. This is the one reader that may open them, and
 * its only caller is the one-time-token route (`withheldDownloadToken`): the
 * route has already checked the conversation's owner, the user gesture and
 * the token. Refuses a file that is not withheld (404: the ordinary routes
 * serve those), so it can never become a second way to read a normal file.
 */
export async function openWithheldFile(
	sha256: string,
	convId: Conversation["_id"] | string
): Promise<StoredFileStream> {
	const file = await lookup(sha256, convId, { allowWithheld: true });
	if (!file) error(404, "File not found");
	const entries = await collections.blobStore.find("files", {
		filename: `${convId.toString()}-${sha256}`,
	});
	if (!entries.some((entry) => withheldOf(entry.metadata))) error(404, "File not found");
	return {
		stream: await collections.blobStore.open("files", file.id),
		name: file.filename,
		mime: file.metadata.mime as string | undefined,
		length: file.length,
	};
}

/**
 * The stored size in bytes of each of a conversation's files, by hash — the
 * stored `length`, read without downloading anything. A hash with no stored
 * file is simply absent. Used to tell the model only what the browser will
 * really mount (`mountNamesByHash`).
 */
export async function storedSizes(
	hashes: readonly string[],
	convId: Conversation["_id"] | string
): Promise<Map<string, number>> {
	const sizes = new Map<string, number>();
	if (hashes.length === 0) return sizes;
	const prefix = `${convId.toString()}-`;
	const stored = await collections.blobStore.find("files", {
		filename: { $in: hashes.map((hash) => `${prefix}${hash}`) },
		"metadata.conversation": convId.toString(),
	});
	for (const file of stored) sizes.set(file.filename.slice(prefix.length), file.length);
	return sizes;
}

/**
 * "Download, never render": the response every stored-attachment route
 * answers with. An `<img>` still displays it (it ignores the disposition);
 * navigating to it saves a file instead of running whatever the bytes are,
 * the sandbox CSP holds even if a browser renders it anyway, and nosniff
 * stops a renderer from second-guessing a model-written Content-Type.
 */
export function attachmentResponse(
	sha256: string,
	file: { value: string; mime?: string }
): Response {
	const b64Value = Buffer.from(file.value, "base64");
	return new Response(b64Value, { headers: attachmentHeaders(sha256, file.mime, b64Value.length) });
}

/** `attachmentResponse`, for a stream: same headers, the body is never held whole. */
export function attachmentStreamResponse(sha256: string, file: StoredFileStream): Response {
	const headers: Record<string, string> = attachmentHeaders(
		sha256,
		file.mime,
		file.range ? file.range.end - file.range.start + 1 : file.length
	);
	if (file.range) {
		headers["Content-Range"] = `bytes ${file.range.start}-${file.range.end}/${file.length}`;
	}
	return new Response(Readable.toWeb(file.stream) as ReadableStream, {
		status: file.range ? 206 : 200,
		headers,
	});
}

/** What keeps a browser from running a stored file, whatever its bytes are. */
export const PROTECTIVE_HEADERS = {
	"Content-Security-Policy": "default-src 'none'; script-src 'none'; style-src 'none'; sandbox;",
	"X-Content-Type-Options": "nosniff",
} as const;

function attachmentHeaders(sha256: string, mime: string | undefined, length: number) {
	return {
		"Content-Type": mime ?? "application/octet-stream",
		...PROTECTIVE_HEADERS,
		"Content-Disposition": `attachment; filename="${sha256.slice(0, 8)}.${
			mime ? mimeTypes.extension(mime) || "bin" : "bin"
		}"`,
		"Content-Length": length.toString(),
		"Accept-Ranges": "bytes",
	};
}
