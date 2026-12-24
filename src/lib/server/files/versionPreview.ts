/** The PDF of an Office file's version, from the store of previews (`office/previewStore.ts`). */
import type { ObjectId } from "mongodb";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import {
	ConversionError,
	isGotenbergEnabled,
	officeFileName,
} from "#lib/server/office/gotenberg.ts";
import { getOrCreatePreview, previewOwner, sourceSha256 } from "#lib/server/office/previewStore.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { digestWithheld, findVersionContent } from "./conversationFiles";
import type { WithheldByPrivacy } from "#lib/types/Message.ts";
import { PROTECTIVE_HEADERS, downloadFile, withheldMessage } from "./downloadFile";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { previewResponse } from "#lib/server/office/previewResponse.ts";
import {
	WithheldDeliverableError,
	downloadDeliverable,
} from "#lib/server/execution/deliverables.ts";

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

/** The status `previewResponse` answers a failure with, as a code here. */
const PREVIEW_STATUS: Record<number, ErrorCode> = {
	404: "unavailable",
	413: "file_too_large",
	415: "unsupported_file_type",
	422: "unsupported_file_type",
	502: "upstream_error",
	503: "unavailable",
	504: "upstream_timeout",
};

/**
 * The PDF of a file a run saved or a message carries, found by its content as the web's two
 * preview addresses do: the web holds no version ids for what its messages list.
 */
export async function contentPreview(
	conversationId: ObjectId,
	contentKey: string,
	options: { name?: string; signal: AbortSignal }
): Promise<Response> {
	const refused = (rule: WithheldByPrivacy) =>
		new ApiProblem("file_withheld", withheldMessage(rule));
	const withheld = await digestWithheld({ _id: conversationId }, contentKey);
	if (withheld) throw refused(withheld);
	const output = (exact: boolean) =>
		downloadDeliverable(conversationId, contentKey, { exact }).catch((err: unknown) => {
			if (err instanceof WithheldDeliverableError) throw refused(err.withheld);
			throw err;
		});
	// The file that has these bytes now, else the attachment, and only then a file that once had them.
	let saved = await output(true);
	let attached: Awaited<ReturnType<typeof downloadFile>> | undefined;
	if (!saved) {
		try {
			attached = await fromWeb(() => downloadFile(contentKey, conversationId, { raw: true }));
		} catch (err) {
			if (!(err instanceof ApiProblem) || err.code !== "not_found") throw err;
			saved = await output(false);
			if (!saved) throw err;
			// These are not the bytes asked for, so the rule on their own digest holds too.
			const rule = await digestWithheld({ _id: conversationId }, sourceSha256(saved.buffer));
			if (rule) throw refused(rule);
		}
	}
	const mime = saved?.mime ?? attached?.mime;
	const name = mime ? officeFileName(mime, options.name ?? saved?.name) : undefined;
	const bytes = saved?.buffer ?? attached?.bytes;
	if (!name || !bytes) {
		throw new ApiProblem("unsupported_file_type", "This file is not an Office document.");
	}
	const response = await previewResponse({
		bytes,
		name,
		owner: previewOwner(saved ? "out" : "att", conversationId.toString(), contentKey),
		signal: options.signal,
	});
	if (response.ok) return response;
	const { message } = (await response.json()) as { message: string };
	throw new ApiProblem(PREVIEW_STATUS[response.status] ?? "upstream_error", message);
}
