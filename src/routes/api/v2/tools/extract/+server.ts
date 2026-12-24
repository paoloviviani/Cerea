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
import { MAX_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { runExtraction } from "#lib/server/tools/extraction.ts";
import { GONE_ENTRY, storedSource } from "#lib/server/tools/source.ts";
import type { ToolRun } from "#lib/types/ToolRun.ts";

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
		const stored = await storedSource(locals.user._id, runId, "extraction");
		if (!stored) return refuse(404, GONE_ENTRY, "refused");
		({ run, bytes, name } = stored);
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
	const readerField = form?.get("reader");
	const outcome = await runExtraction({
		userId: locals.user._id,
		token: locals.token,
		source: { run, bytes, name },
		pages: typeof pagesField === "string" ? pagesField : undefined,
		reader: typeof readerField === "string" ? readerField : "",
	});
	if (!outcome.ok) {
		return json(
			{
				error: outcome.error,
				kind: outcome.kind,
				...(outcome.withheld ? { withheld: outcome.withheld } : {}),
			},
			{ status: outcome.status }
		);
	}
	return json(outcome.value);
};
