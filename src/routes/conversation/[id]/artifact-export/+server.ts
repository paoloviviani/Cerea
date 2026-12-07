import { authCondition } from "$lib/server/auth";
import { collections } from "$lib/server/database";
import {
	createDocument,
	isDocumentsConfigured,
	DocumentsError,
} from "$lib/server/documents/client";
import {
	ConversionError,
	convertHtmlToPdf,
	isGotenbergEnabled,
	markdownToHtml,
} from "$lib/server/office/gotenberg";
import { collectArtifacts } from "$lib/utils/artifacts";
import type { Message } from "$lib/types/Message";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import type { RequestHandler } from "./$types";

/**
 * "Download as Word / PDF" for a Markdown document (native document, C273). Word is the document
 * service's `markdown` shorthand (headings, lists, tables, links and code become real Word
 * styles). PDF is Gotenberg's Chromium over the chat's own Markdown rendering where Gotenberg is
 * deployed, else the document service's PDF. Neither offered: 501, and the page shows no button.
 */
export const GET: RequestHandler = async ({ locals, params, url, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const format = url.searchParams.get("format");
	if (format !== "docx" && format !== "pdf") error(400, "Unknown format");
	const identifier = url.searchParams.get("identifier") ?? "";
	const conversation = await collections.conversations.findOne(
		{ _id: new ObjectId(params.id), ...authCondition(locals) },
		{
			projection: {
				messages: { id: 1, from: 1, content: 1, oneVersionPerTurn: 1, artifactEdits: 1 },
				prunedArtifactVersions: 1,
			},
		}
	);
	if (!conversation) error(404, "Conversation not found");
	const artifact = collectArtifacts(
		(conversation.messages as Message[]).filter((m) => m.from === "assistant"),
		undefined,
		new Set(conversation.prunedArtifactVersions ?? [])
	).artifacts.get(identifier);
	const wanted = Number(url.searchParams.get("version") ?? "");
	const version =
		(Number.isInteger(wanted) && wanted > 0 ? artifact?.versions[wanted - 1] : undefined) ??
		artifact?.versions.at(-1);
	if (!artifact || !version || version.deleted || version.type !== "markdown") {
		error(404, "No such document");
	}
	const stem = identifier.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80) || "document";
	const started = Date.now();
	try {
		let bytes: Buffer;
		let contentType: string;
		if (format === "pdf" && isGotenbergEnabled()) {
			bytes = await convertHtmlToPdf(markdownToHtml(version.content), {
				title: version.title,
				signal: request.signal,
			});
			contentType = "application/pdf";
		} else if (isDocumentsConfigured()) {
			const made = await createDocument(
				{
					format,
					spec: { markdown: version.content, title: version.title },
					file_name: `${stem}.${format}`,
				},
				[],
				undefined,
				{ signal: request.signal }
			);
			bytes = made.bytes;
			contentType = made.content_type;
		} else {
			error(501, "This deployment cannot make this file.");
		}
		return new Response(new Uint8Array(bytes), {
			headers: {
				"content-type": contentType,
				"content-disposition": `attachment; filename="${stem}.${format}"`,
				"x-export-ms": String(Date.now() - started),
				"cache-control": "private, no-store",
			},
		});
	} catch (err) {
		if (err instanceof ConversionError) error(502, err.message);
		if (err instanceof DocumentsError) error(502, "The document could not be made.");
		throw err;
	}
};
