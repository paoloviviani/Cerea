import { Readable, Transform } from "node:stream";

import { collections } from "#lib/server/database.ts";
import { findContentBlob } from "#lib/server/blobs/contentAddressed.ts";
import { authenticateTicket, consumeTicket, TransferError } from "./tickets";

/** One `Range: bytes=…` (a single range; several are answered with the whole file, as RFC 9110 allows). */
export function parseRange(
	header: string | null,
	size: number
): { start: number; end: number } | "invalid" | null {
	if (!header) return null;
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m || (m[1] === "" && m[2] === "")) return header.includes(",") ? null : "invalid";
	let start: number;
	let end: number;
	if (m[1] === "") {
		const n = Number(m[2]);
		if (n === 0) return "invalid";
		start = Math.max(size - n, 0);
		end = size - 1;
	} else {
		start = Number(m[1]);
		end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
	}
	if (start >= size || start > end) return "invalid";
	return { start, end };
}

function plain(status: number, message: string, headers: Record<string, string> = {}): Response {
	return new Response(`${message}\n`, {
		status,
		headers: { "content-type": "text/plain", "cache-control": "no-store", ...headers },
	});
}

/** `GET`/`HEAD` of the blob a download ticket is bound to, with `Range`. The ticket is used up when the last byte has been sent. */
export async function handleDownload(request: Request): Promise<Response> {
	let ticket;
	try {
		ticket = await authenticateTicket(request.headers, "download", new Date(), {
			allowConsumed: true,
		});
	} catch (err) {
		if (err instanceof TransferError) return plain(err.status, err.message);
		throw err;
	}
	if (!ticket.sha256) return plain(401, "Invalid ticket");
	const blob = await findContentBlob(collections.blobStore, ticket.userId, ticket.sha256);
	if (!blob) return plain(404, "The file is gone");
	const size = blob.length;
	if (size > ticket.maxSize) return plain(413, "The file is larger than the ticket allows");

	const range = parseRange(request.headers.get("range"), size);
	// A used-up ticket only resumes: a Range that starts past zero, so a dropped last chunk can be
	// fetched again until the ticket expires (binding and expiry are checked above). A fresh whole
	// read of a used ticket is refused as before.
	if (ticket.consumedAt && !(range && range !== "invalid" && range.start > 0))
		return plain(410, "The ticket was already used");
	if (range === "invalid")
		return plain(416, "Range not satisfiable", { "content-range": `bytes */${size}` });
	const start = range?.start ?? 0;
	const end = range?.end ?? size - 1;
	const headers: Record<string, string> = {
		"accept-ranges": "bytes",
		"content-type": "application/octet-stream",
		"content-length": String(size === 0 ? 0 : end - start + 1),
		etag: `"${ticket.sha256}"`,
		"x-content-sha256": ticket.sha256,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		// Bytes of a machine file are data, never a page: if a browser is ever pointed at this
		// URL it downloads them and runs nothing.
		"content-disposition": "attachment",
		"content-security-policy": "sandbox",
	};
	if (range) headers["content-range"] = `bytes ${start}-${end}/${size}`;
	const status = range ? 206 : 200;
	if (request.method === "HEAD") return new Response(null, { status, headers });
	if (size === 0) {
		await consumeTicket(ticket._id);
		return new Response(null, { status, headers });
	}

	const source = await collections.blobStore.open("files", blob.id, { range: { start, end } });
	const reachedEnd = end === size - 1;
	const tap = new Transform({
		transform: (chunk, _enc, cb) => cb(null, chunk),
		flush(cb) {
			(reachedEnd ? consumeTicket(ticket._id) : Promise.resolve()).then(() => cb(), cb);
		},
	});
	source.on("error", (err) => tap.destroy(err));
	return new Response(Readable.toWeb(source.pipe(tap)) as ReadableStream, { status, headers });
}
