/**
 * Word and PDF files of a Markdown document of a chat (native document, C273), and the pictures
 * its editor adds. Shared by `/conversation/[id]/artifact-export`, `artifact-edit/image` and
 * `/api/v3`; the caller has checked that the conversation is theirs, except where it takes
 * `locals`. Failures are SvelteKit `error()`s.
 */
import { error } from "@sveltejs/kit";
import { fileTypeFromBuffer } from "file-type";
import { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { newestArtifacts, pathTo } from "#lib/server/artifactEdits/branch.ts";
import { withArtifactEdits } from "#lib/server/artifactEdits/rows.ts";
import { DocumentExportError, makeDocumentFile } from "#lib/server/artifactEdits/exportDocument.ts";
import { noteRunProducer, storeDeliverable } from "#lib/server/execution/deliverables.ts";
import {
	AttachmentTooLargeError,
	UnsupportedAttachmentError,
	writeAttachment,
} from "#lib/server/files/uploadFile.ts";
import { collectArtifacts, type ArtifactVersion } from "#lib/utils/artifacts.ts";
import { PICTURE_MIMES, fileRef } from "#lib/utils/documentFiles.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageUpdateType,
	type MessageCodeExecutionOutputsUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";

/**
 * A version of a Markdown document of the user's chat. `wanted` is its number (absent: the
 * latest), counted on the branch of `messageId`, the message that made it; without it, on the
 * newest branch that writes the document.
 */
export async function documentOf(
	req: { locals: App.Locals; params: { id: string } },
	identifier: string,
	wanted?: number,
	messageId?: string
) {
	if (!req.locals.user && !req.locals.sessionId) error(401, "Unauthorized");
	if (!ObjectId.isValid(req.params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(req.params.id);
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(req.locals) },
		{
			projection: {
				messages: { id: 1, from: 1, content: 1, oneVersionPerTurn: 1, ancestors: 1 },
				prunedArtifactVersions: 1,
			},
		}
	);
	if (!conversation) error(404, "Conversation not found");
	const messages = await withArtifactEdits(conversationId, conversation.messages as Message[]);
	const pruned = new Set(conversation.prunedArtifactVersions ?? []);
	const artifact = messageId
		? collectArtifacts(pathTo(messages, messageId) ?? [], undefined, pruned).artifacts.get(
				identifier
			)
		: newestArtifacts(messages, pruned).get(identifier);
	const version: ArtifactVersion | undefined =
		wanted === undefined ? artifact?.versions.at(-1) : artifact?.versions[wanted - 1];
	// A number counted on one branch must name a version that message made.
	const elsewhere =
		wanted !== undefined &&
		messageId !== undefined &&
		version?.messageId !== messageId &&
		version?.branchId !== messageId;
	if (!artifact || !version || elsewhere || version.deleted || version.type !== "markdown") {
		error(404, "No such document");
	}
	return { conversationId, version };
}

const stemOf = (identifier: string) =>
	identifier.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80) || "document";

function failed(err: unknown): never {
	if (err instanceof DocumentExportError) error(err.status as 422, err.message);
	throw err;
}

/** "Download as Word / PDF": the bytes and the headers to send them with. */
export async function downloadDocument(
	req: { locals: App.Locals; params: { id: string } },
	identifier: string,
	wanted: number | undefined,
	format: "docx" | "pdf",
	signal: AbortSignal,
	messageId?: string
): Promise<Response> {
	const { conversationId, version } = await documentOf(req, identifier, wanted, messageId);
	const stem = stemOf(identifier);
	const started = Date.now();
	try {
		const made = await makeDocumentFile({
			conversationId,
			markdown: version.content,
			title: version.title,
			format,
			fileStem: stem,
			signal,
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
}

/**
 * "Make a Word file": the same file, stored as a file of the conversation and put in the chat as
 * a card on the answer that holds the document.
 */
export async function makeWordFile(
	req: { locals: App.Locals; params: { id: string } },
	input: { identifier: string; version: number; messageId: string },
	signal: AbortSignal
) {
	const { identifier, messageId } = input;
	const { conversationId, version } = await documentOf(req, identifier, input.version, messageId);
	// The card sits on an assistant answer of this chat: the one named, or the version's own when
	// the name is the question a hand edit counts from.
	const isAnswer = async (id: string) => {
		const found = await collections.conversations.findOne(
			{ _id: conversationId, "messages.id": id },
			{ projection: { messages: { $elemMatch: { id } } } }
		);
		return found?.messages?.[0]?.from === "assistant";
	};
	const cardId = (await isAnswer(messageId)) ? messageId : version.messageId;
	if (cardId !== messageId && !(await isAnswer(cardId))) error(404, "No such version");
	const stem = stemOf(identifier);
	try {
		const made = await makeDocumentFile({
			conversationId,
			markdown: version.content,
			title: version.title,
			format: "docx",
			fileStem: stem,
			signal,
		});
		const stored = await storeDeliverable({
			conversationId,
			userId: req.locals.user?._id,
			name: `${stem}.docx`,
			mime: made.contentType,
			bytes: made.bytes,
			tool: "document_export",
			summary: `Word file of ${version.title ?? identifier}`,
		});
		if (!stored.ok) error(stored.status, stored.error);
		await noteRunProducer(conversationId, [stored.ref], cardId).catch(() => undefined);
		const runKey = `export:${identifier}:${version.version}`;
		const fingerprint = stored.ref.sha256;
		await collections.codeRunFiles
			.updateOne(
				{ conversationId, messageId: cardId, runKey, fingerprint },
				{
					$set: { files: [stored.ref] },
					$setOnInsert: {
						conversationId,
						messageId: cardId,
						runKey,
						fingerprint,
						createdAt: new Date(),
					},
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
		return { update, name: stored.ref.name };
	} catch (err) {
		failed(err);
	}
}

/**
 * A picture added in the document editor: stored as a file of the chat, the same store and limits
 * as an upload, and answered as the reference the Markdown holds (`utils/documentFiles.ts`).
 */
export async function storeDocumentPicture(
	conversationId: ObjectId,
	file: File,
	token: string | undefined
) {
	// What the bytes are decides, not what the browser said.
	const sniffed = (await fileTypeFromBuffer(new Uint8Array(await file.arrayBuffer())))?.mime;
	if (!sniffed || !PICTURE_MIMES.has(sniffed)) error(415, "Only pictures can be added here.");
	try {
		const stored = await writeAttachment(
			new File([file], file.name || "picture", { type: sniffed }),
			conversationId.toString(),
			token
		);
		return { ref: fileRef(stored.value), sha256: stored.value, mime: stored.mime };
	} catch (err) {
		if (err instanceof AttachmentTooLargeError) error(413, err.message);
		if (err instanceof UnsupportedAttachmentError) error(415, err.message);
		throw err;
	}
}
