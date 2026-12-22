/**
 * The bytes of one version over HTTP: what the download routes promise (an attachment a browser
 * never renders), with a validator and ranges.
 */
import { Readable } from "node:stream";

import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { attachmentDisposition } from "./contentDisposition.ts";
import { findVersionContent } from "./conversationFiles.ts";
import { parseRange, PROTECTIVE_HEADERS, withheldMessage } from "./downloadFile.ts";
import { thumbnailResponse } from "./thumbnail.ts";

type Found = NonNullable<Awaited<ReturnType<typeof findVersionContent>>>;

const gone = () => new ApiProblem("not_found", "The content of this file is no longer there.");

/** `If-None-Match` names this entity (weak comparison, RFC 9110). */
const matches = (header: string | null, etag: string) =>
	!!header &&
	header
		.split(",")
		.map((tag) => tag.trim().replace(/^W\//, ""))
		.some((tag) => tag === etag || tag === "*");

/** The range to serve; null for the whole file. */
function rangeOf(request: Request, etag: string, size: number) {
	const condition = request.headers.get("if-range");
	// Only our strong tag keeps a range: anything else means "send it all again".
	if ((condition !== null && condition !== etag) || size === 0) return null;
	try {
		return parseRange(request.headers.get("range"), size);
	} catch {
		throw new ApiProblem("range_not_satisfiable", "The range is outside the file.", {
			headers: { "content-range": `bytes */${size}` },
		});
	}
}

async function open(found: Found, range?: { start: number; end: number }) {
	const opened = await found.open({ range });
	if (opened.status === "withheld") throw new ApiProblem("file_withheld", opened.message);
	if (opened.status !== "ok") throw gone();
	return opened;
}

async function bytesOf(found: Found): Promise<Buffer> {
	const { stream } = await open(found);
	const pieces: Buffer[] = [];
	for await (const piece of stream) pieces.push(Buffer.from(piece));
	return Buffer.concat(pieces);
}

export async function serveVersion(
	found: Found,
	request: Request,
	thumb: number | null
): Promise<Response> {
	const { version } = found;
	if (version.withheld) {
		throw new ApiProblem("file_withheld", withheldMessage(version.withheld));
	}
	const { size, contentKey, mime } = version;
	if (size === null || !version.available) throw gone();

	if (thumb !== null) {
		const response = await thumbnailResponse({
			sha256: contentKey,
			size: thumb,
			mime,
			request,
			read: () => bytesOf(found),
		});
		// A version can change under its id, so a copy is checked again.
		response.headers.set("Cache-Control", "private, no-cache");
		return response;
	}

	const etag = `"${contentKey}"`;
	const headers: Record<string, string> = {
		...PROTECTIVE_HEADERS,
		ETag: etag,
		"Cache-Control": "private, no-cache",
		"Accept-Ranges": "bytes",
		"Content-Disposition": attachmentDisposition(version.name),
	};
	if (matches(request.headers.get("if-none-match"), etag)) {
		return new Response(null, { status: 304, headers });
	}
	const range = rangeOf(request, etag, size);
	headers["Content-Type"] = mime || "application/octet-stream";
	headers["Content-Length"] = String(range ? range.end - range.start + 1 : size);
	if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
	const status = range ? 206 : 200;
	if (request.method === "HEAD" || size === 0) return new Response(null, { status, headers });
	const opened = await open(found, range ?? undefined);
	return new Response(Readable.toWeb(opened.stream) as ReadableStream, { status, headers });
}
