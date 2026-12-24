/** The PDF of an Office file's version, from the store of previews (`office/previewStore.ts`). */
import type { ObjectId } from "mongodb";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import {
	ConversionError,
	isGotenbergEnabled,
	officeFileName,
} from "#lib/server/office/gotenberg.ts";
import { getOrCreatePreview, previewOwner } from "#lib/server/office/previewStore.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { findVersionContent } from "./conversationFiles";
import { PROTECTIVE_HEADERS } from "./downloadFile";

/** What each failure of the converter is to a client, in words of our own. */
const FAILURES: Record<string, [ErrorCode, string]> = {
	unsupported: ["unsupported_file_type", "This file cannot be shown as a PDF."],
	rejected: ["unsupported_file_type", "This file cannot be shown as a PDF."],
	too_large: ["file_too_large", "This file is too large to show as a PDF."],
	timeout: ["upstream_timeout", "Making the preview took too long."],
	busy: ["unavailable", "Other previews are being made. Try again in a moment."],
	unavailable: ["unavailable", "Previews are not available."],
};

export async function versionPreview(
	conversation: { _id: ObjectId },
	fileId: string,
	versionId: string,
	options: { leafId?: string; signal?: AbortSignal }
): Promise<Response> {
	const found = await findVersionContent(conversation, fileId, versionId, {
		leafId: options.leafId,
	});
	if (!found) throw new ApiProblem("not_found", "There is no such version of this file.");
	const { version } = found;
	const name = officeFileName(version.mime, version.name);
	if (!name) {
		throw new ApiProblem("unsupported_file_type", "This file is not an Office document.");
	}
	if (!isGotenbergEnabled()) {
		throw new ApiProblem("unavailable", "Previews are not available.");
	}
	const opened = await found.open();
	if (opened.status === "withheld") throw new ApiProblem("file_withheld", opened.message);
	if (opened.status !== "ok") throw new ApiProblem("gone", "That version has no content any more.");
	const pieces: Buffer[] = [];
	for await (const piece of opened.stream) pieces.push(Buffer.from(piece));
	try {
		const { pdf } = await getOrCreatePreview({
			bytes: Buffer.concat(pieces),
			name,
			owner: previewOwner(
				version.isAttachment ? "att" : "out",
				conversation._id.toString(),
				version.contentKey
			),
			signal: options.signal,
		});
		return new Response(new Uint8Array(pdf), {
			headers: {
				...PROTECTIVE_HEADERS,
				"Content-Type": "application/pdf",
				"Content-Disposition": 'attachment; filename="preview.pdf"',
				"Content-Length": String(pdf.byteLength),
				"Cache-Control": "private, no-store",
			},
		});
	} catch (err) {
		if (!(err instanceof ConversionError)) throw err;
		const [code, detail] = FAILURES[err.kind] ?? [
			"upstream_error",
			"The preview could not be made.",
		];
		throw new ApiProblem(code, detail);
	}
}
