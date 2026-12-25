import { downloadDocument, makeWordFile } from "#lib/server/artifactEdits/documentFile.ts";
import { error, json } from "@sveltejs/kit";
import { z } from "zod";
import type { RequestHandler } from "./$types";

/**
 * Word and PDF files of a Markdown document (native document, C273).
 *
 * GET: "Download as Word / PDF". POST: "Make a Word file". Both are in
 * `server/artifactEdits/documentFile.ts`; the conversion is `artifactEdits/exportDocument.ts`.
 * Neither possible here: 501.
 */
export const GET: RequestHandler = async ({ locals, params, url, request }) => {
	const format = url.searchParams.get("format");
	if (format !== "docx" && format !== "pdf") error(400, "Unknown format");
	const version = url.searchParams.get("version");
	return downloadDocument(
		{ locals, params },
		url.searchParams.get("identifier") ?? "",
		version ? Number(version) : undefined,
		format,
		request.signal,
		url.searchParams.get("messageId") || undefined
	);
};

const makeBody = z.object({
	identifier: z.string().min(1).max(64),
	version: z.number().int().min(1),
	messageId: z.string().min(1).max(128),
});

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const parsed = makeBody.safeParse(await request.json().catch(() => undefined));
	if (!parsed.success) error(400, "Invalid request");
	return json(await makeWordFile({ locals, params }, parsed.data, request.signal));
};
