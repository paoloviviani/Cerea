import { authCondition } from "$lib/server/auth";
import { collections } from "$lib/server/database";
import { DocumentsError } from "$lib/server/documents/client";
import { ConversionError } from "$lib/server/office/gotenberg";
import { ExportUnavailableError, makeDocumentFile } from "$lib/server/artifactEdits/exportDocument";
import { noteRunProducer, storeDeliverable } from "$lib/server/execution/deliverables";
import { collectArtifacts, type ArtifactVersion } from "$lib/utils/artifacts";
import {
	MessageCodeExecutionUpdateType,
	MessageUpdateType,
	type MessageCodeExecutionOutputsUpdate,
} from "$lib/types/MessageUpdate";
import type { Message } from "$lib/types/Message";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import type { RequestHandler } from "./$types";

/**
 * Word and PDF files of a Markdown document (native document, C273).
 *
 * GET: "Download as Word / PDF". POST: "Make a Word file": the same file, stored as a file of the
 * conversation and put in the chat as a card on the answer that holds the document. The
 * conversion itself is `artifactEdits/exportDocument.ts`. Neither possible here: 501.
 */
async function documentOf(
	req: { locals: App.Locals; params: { id: string } },
	identifier: string,
	wanted: number
) {
	if (!req.locals.user && !req.locals.sessionId) error(401, "Unauthorized");
	if (!ObjectId.isValid(req.params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(req.params.id);
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...authCondition(req.locals) },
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
	const version: ArtifactVersion | undefined =
		(Number.isInteger(wanted) && wanted > 0 ? artifact?.versions[wanted - 1] : undefined) ??
		artifact?.versions.at(-1);
	if (!artifact || !version || version.deleted || version.type !== "markdown") {
		error(404, "No such document");
	}
	return { conversationId, version };
}

const stemOf = (identifier: string) =>
	identifier.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80) || "document";

function failed(err: unknown): never {
	if (err instanceof ExportUnavailableError) error(501, "This deployment cannot make this file.");
	if (err instanceof ConversionError) error(502, err.message);
	if (err instanceof DocumentsError) error(502, "The document could not be made.");
	throw err;
}

export const GET: RequestHandler = async ({ locals, params, url, request }) => {
	const format = url.searchParams.get("format");
	if (format !== "docx" && format !== "pdf") error(400, "Unknown format");
	const identifier = url.searchParams.get("identifier") ?? "";
	const { conversationId, version } = await documentOf(
		{ locals, params },
		identifier,
		Number(url.searchParams.get("version") ?? "")
	);
	const stem = stemOf(identifier);
	const started = Date.now();
	try {
		const made = await makeDocumentFile({
			conversationId,
			markdown: version.content,
			title: version.title,
			format,
			fileName: `${stem}.${format}`,
			signal: request.signal,
		});
		return new Response(new Uint8Array(made.bytes), {
			headers: {
				"content-type": made.contentType,
				"content-disposition": `attachment; filename="${stem}.${format}"`,
				"x-export-ms": String(Date.now() - started),
				"cache-control": "private, no-store",
			},
		});
	} catch (err) {
		failed(err);
	}
};

const makeBody = z.object({
	identifier: z.string().min(1).max(64),
	version: z.number().int().min(1),
	messageId: z.string().min(1).max(128),
});

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const parsed = makeBody.safeParse(await request.json().catch(() => undefined));
	if (!parsed.success) error(400, "Invalid request");
	const { identifier, messageId } = parsed.data;
	const { conversationId, version } = await documentOf(
		{ locals, params },
		identifier,
		parsed.data.version
	);
	// The card sits on an assistant answer of this chat: the one that holds this version.
	const host = await collections.conversations.findOne(
		{ _id: conversationId, "messages.id": messageId },
		{ projection: { messages: { $elemMatch: { id: messageId } } } }
	);
	if (host?.messages?.[0]?.from !== "assistant") error(404, "No such version");
	const stem = stemOf(identifier);
	try {
		const made = await makeDocumentFile({
			conversationId,
			markdown: version.content,
			title: version.title,
			format: "docx",
			fileName: `${stem}.docx`,
			signal: request.signal,
		});
		const stored = await storeDeliverable({
			conversationId,
			userId: locals.user?._id,
			name: `${stem}.docx`,
			mime: made.contentType,
			bytes: made.bytes,
			tool: "document_export",
			summary: `Word file of ${version.title ?? identifier}`,
		});
		if (!stored.ok) error(stored.status, stored.error);
		await noteRunProducer(conversationId, [stored.ref], messageId).catch(() => undefined);
		const runKey = `export:${identifier}:${version.version}`;
		const fingerprint = stored.ref.sha256;
		await collections.codeRunFiles
			.updateOne(
				{ conversationId, messageId, runKey, fingerprint },
				{
					$set: { files: [stored.ref] },
					$setOnInsert: { conversationId, messageId, runKey, fingerprint, createdAt: new Date() },
				},
				{ upsert: true }
			)
			.catch((err: { code?: number }) => {
				if (err?.code !== 11000) throw err;
			});
		const update: MessageCodeExecutionOutputsUpdate = {
			type: MessageUpdateType.CodeExecution,
			subtype: MessageCodeExecutionUpdateType.Outputs,
			runKey,
			files: [stored.ref],
		};
		return json({ update, name: stored.ref.name });
	} catch (err) {
		failed(err);
	}
};
