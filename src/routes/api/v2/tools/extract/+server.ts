/**
 * Tools → Document extraction: one document in, its text (Markdown where the reader gives it) out.
 *
 * Multipart: `file` (required), `pages` (a PDF's pages, "3" or "2-4, 7"; absent: all), `reader` (one
 * of the user's own document readers; absent: the deployment default). The work is
 * `extractDocumentForUser`, the chat's extraction path as the user: metering, access groups and
 * privacy routing apply as for an upload. A reader that cannot select pages reads the whole
 * document; the answer says so (`wholeRead`).
 *
 * Nothing is kept: the file and its text live for the request.
 *
 * Failures answer `{ error, kind }` with the helper's user-facing reason and its status.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { MAX_ATTACHMENT_BYTES } from "$lib/constants/mime";
import { requireAuth } from "$lib/server/api/utils/requireAuth";
import { EXTRACT_MAX_SELECTED_PAGES, extractDocumentForUser } from "$lib/server/extractFile";
import { readerModelsFor } from "$lib/server/knowledge/readers";
import { logger } from "$lib/server/logger";
import { parsePages } from "$lib/server/textGeneration/builtinTools/lookDocTool";

const refuse = (status: number, error: string, kind = "unsupported") =>
	json({ error, kind }, { status });

export const POST: RequestHandler = async ({ locals, request }) => {
	requireAuth(locals);
	if (!locals.user) return refuse(401, "Sign in to use Document extraction.", "no-credential");

	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES + 1024 * 1024) {
		return refuse(413, `Documents are limited to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
	}
	const form = await request.formData().catch(() => null);
	const file = form?.get("file");
	if (!(file instanceof File) || !file.name) {
		return refuse(400, "Send one document in the `file` field.");
	}
	if (file.size > MAX_ATTACHMENT_BYTES) {
		return refuse(
			413,
			`"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB: documents are limited to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`
		);
	}

	const pagesField = form?.get("pages");
	const parsed = parsePages(
		typeof pagesField === "string" ? pagesField : undefined,
		EXTRACT_MAX_SELECTED_PAGES
	);
	if (!parsed.ok) {
		return refuse(400, parsed.error.replaceAll("look_doc shows at most", "a read takes at most"));
	}
	const readerField = form?.get("reader");
	const reader = typeof readerField === "string" ? readerField.trim() : "";
	if (reader) {
		const allowed = (await readerModelsFor(locals.token)) ?? [];
		if (!allowed.some((r) => r.id === reader)) {
			return refuse(400, `The document reader "${reader}" is not available to you.`, "refused");
		}
	}

	const read = await extractDocumentForUser({
		token: locals.token,
		bytes: new Uint8Array(await file.arrayBuffer()),
		name: file.name,
		...(parsed.pages ? { pages: parsed.pages } : {}),
		...(reader ? { readerModel: reader } : {}),
	});
	if (!read.ok) {
		logger.info({ kind: read.kind, status: read.status }, "tools_extract_failed");
		return json(
			{
				error: read.reason,
				kind: read.kind,
				...(read.withheld ? { withheld: read.withheld } : {}),
			},
			{ status: read.status }
		);
	}
	return json({
		text: read.text,
		pages: read.pages,
		filename: file.name,
		mime: read.mime,
		pagesSelected: read.pagesSelected,
		wholeRead: read.wholeRead,
		pagesIgnored: read.pagesIgnored,
		unpaged: read.unpaged,
		readerFallback: read.readerFallback,
		...(read.reader ? { reader: read.reader } : {}),
	});
};
