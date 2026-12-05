/**
 * Tools → Document extraction: one document in, its text (Markdown where the reader gives it) out.
 *
 * Multipart: `file` (required), `pages` (a PDF's pages, "3" or "2-4, 7"; absent: all), `reader` (one
 * of the user's own document readers; absent: the deployment default). The work is
 * `extractDocumentForUser`, the chat's extraction path as the user: metering, access groups and
 * privacy routing apply as for an upload. A reader that cannot select pages reads the whole
 * document; the answer says so (`wholeRead`).
 *
 * The document and its text are kept as an entry of the user's Tools history (`runs.ts`), until they
 * delete it, like a chat's attachments. `runId` (instead of `file`) reads an entry's stored document
 * again: the same reader and pages answer from the stored text, with no second billed call; other
 * options add a result to the entry. A failed new upload keeps nothing.
 *
 * Failures answer `{ error, kind }` with the helper's user-facing reason and its status.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { MAX_ATTACHMENT_BYTES } from "$lib/constants/mime";
import { requireAuth } from "$lib/server/api/utils/requireAuth";
import { EXTRACT_MAX_SELECTED_PAGES, extractDocumentForUser } from "$lib/server/extractFile";
import { readerModelsFor } from "$lib/server/knowledge/readers";
import {
	addToolRunResult,
	createToolRun,
	getToolRun,
	normalizeOptions,
	readToolRunFile,
	readToolRunResult,
	resultKey,
	toView,
} from "$lib/server/tools/runs";
import type { ToolRun } from "$lib/types/ToolRun";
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
	const runField = form?.get("runId");
	const runId = typeof runField === "string" ? runField.trim() : "";
	let run: ToolRun | null = null;
	let bytes: Uint8Array;
	let name: string;
	if (runId) {
		run = await getToolRun(locals.user._id, runId, "extraction");
		const stored = run ? await readToolRunFile(run) : null;
		if (!run || !stored) {
			return refuse(404, "That entry no longer exists. Choose the file again.", "refused");
		}
		bytes = new Uint8Array(stored);
		name = run.name;
	} else {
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
		bytes = new Uint8Array(await file.arrayBuffer());
		name = file.name;
	}

	const pagesField = form?.get("pages");
	const pagesText = typeof pagesField === "string" ? pagesField : undefined;
	const parsed = parsePages(pagesText, EXTRACT_MAX_SELECTED_PAGES);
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

	// The stored result is keyed by what was asked: the reader as picked ("" = the default) and the
	// pages as a sorted list, so "2-3" and "3, 2" are the same read.
	const options = normalizeOptions({
		model: reader,
		pages: parsed.pages ? [...new Set(parsed.pages)].sort((x, y) => x - y).join(",") : "",
	});
	if (run) {
		const stored = await readToolRunResult(run, resultKey(options));
		if (stored) {
			return json({ ...stored.payload, cached: true, filename: run.name, run: toView(run) });
		}
	}

	const read = await extractDocumentForUser({
		token: locals.token,
		bytes,
		name,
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
	const payload = {
		text: read.text,
		pages: read.pages,
		mime: read.mime,
		pagesSelected: read.pagesSelected,
		wholeRead: read.wholeRead,
		pagesIgnored: read.pagesIgnored,
		unpaged: read.unpaged,
		readerFallback: read.readerFallback,
		...(read.reader ? { reader: read.reader } : {}),
	};
	let view = null;
	try {
		const kept = run
			? await addToolRunResult(run, { options, producedBy: read.reader, payload })
			: await createToolRun({
					userId: locals.user._id,
					tool: "extraction",
					name,
					mime: read.mime,
					bytes,
					options,
					producedBy: read.reader,
					payload,
				});
		view = toView(kept);
	} catch (err) {
		// The user paid for this: they get the text even when it could not be kept.
		logger.error({ err }, "tools_extract_keep_failed");
	}
	return json({ ...payload, cached: false, filename: name, run: view });
};
