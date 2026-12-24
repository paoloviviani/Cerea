import { REASONING_EFFORTS } from "#lib/utils/reasoningEfforts.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { ringChats } from "#lib/server/bus/channels.ts";
import { validModelIdSchema } from "#lib/server/models.ts";
import { isSelectableCatalogueId } from "#lib/server/visibleModels.ts";
import { conversationOwnerFilter, isSelectableModel } from "#lib/server/customModels.ts";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { deviceLocationSchema } from "#lib/utils/location.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import {
	AttachmentTooLargeError,
	UnsupportedAttachmentError,
} from "#lib/server/files/uploadFile.ts";
import { uploadMessageFiles } from "#lib/server/files/messageAttachments.ts";
import { resolveHashFiles } from "#lib/server/files/resolveHashFiles.ts";
import {
	attachmentSizeRefusal,
	attachmentsTotalFit,
	MAX_MESSAGE_ATTACHMENTS_BYTES,
} from "#lib/constants/mime.ts";
import { deleteConversationStorage } from "#lib/server/conversationStorage.ts";
import { isMessageId } from "#lib/utils/tree/isMessageId.ts";
import { parseAttachedKnowledgeBaseIds } from "#lib/server/projects.ts";
import { logger } from "#lib/server/logger.ts";
import { applyConversationSettings } from "#lib/server/conversationSettings.ts";
import { userDocumentReader } from "#lib/server/files/userReader.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import {
	httpRefusal,
	openTurnConversation,
	prepareTurn,
	refuseTooLong,
	storeTurn,
} from "#lib/server/generation/startTurn.ts";
import { createTurnRun } from "#lib/server/generation/runTurn.ts";

export async function POST({ request, locals, params, getClientAddress }) {
	const id = z.string().parse(params.id);
	const convId = new ObjectId(id);
	const promptedAt = new Date();

	const userId = locals.user?._id ?? locals.sessionId;

	// check user
	if (!userId) {
		error(401, "Unauthorized");
	}

	const conv = await openTurnConversation(locals, convId);

	// finally parse the content of the request
	const form = await request.formData();

	const json = form.get("data");

	if (!json || typeof json !== "string") {
		error(400, "Invalid request");
	}

	const {
		inputs: newPrompt,
		id: messageId,
		is_retry: isRetry,
		dictated,
		resumeElicitationId,
		userMessageId: proposedUserId,
		assistantMessageId: proposedAssistantId,
		generationId,
		timezone,
		location,
	} = z
		.object({
			id: z.string().uuid().refine(isMessageId).optional(), // parent message id to append to for a normal message, or the message id for a retry/continue
			// client-chosen id for this generation run, echoed back by the stop
			// request so a stop point can be matched to the run it belongs to
			generationId: z.string().uuid().optional(),
			inputs: z.optional(
				z
					.string()
					.min(1)
					.transform((s) => s.replace(/\r\n/g, "\n"))
			),
			is_retry: z.optional(z.boolean()),
			/** Some of the text was spoken (a transcript or the browser's dictation). */
			dictated: z.optional(z.boolean()),
			/** Continue the tool call a durable elicitation parked, before generating. */
			resumeElicitationId: z.optional(z.string().uuid()),
			/**
			 * Ids the tab minted for the messages this send creates (C156), so it never has to
			 * swap them for the server's. Validated below; absent for older tabs and API callers.
			 */
			userMessageId: z.optional(z.string()),
			assistantMessageId: z.optional(z.string()),
			timezone: z.optional(z.string()),
			/** Device coordinates, rounded; ignored unless the person's setting is "device". */
			location: deviceLocationSchema,
			files: z.optional(
				z.array(
					z.object({
						type: z.literal("base64").or(z.literal("hash")),
						name: z.string(),
						value: z.string(),
						mime: z.string(),
					})
				)
			),
		})
		.parse(JSON.parse(json));

	/** The form's files, read and stored once the send has passed what comes before them. */
	const attachments = async (conv: Conversation) => {
		// The files of one message together stay under the request body limit.
		const uploaded = form.getAll("files").filter((entry): entry is File => entry instanceof File);
		if (!attachmentsTotalFit(uploaded.map((file) => file.size))) {
			error(
				413,
				`The attachments are too large together: a message takes up to ${MAX_MESSAGE_ATTACHMENTS_BYTES / 1024 / 1024} MB of files in all.`
			);
		}

		const inputFiles = await Promise.all(
			form
				.getAll("files")
				.filter((entry): entry is File => entry instanceof File && entry.size > 0)
				.map(async (file) => {
					const [type, ...name] = file.name.split(";");

					const kind = z.enum(["base64", "hash", "binary"]).parse(type);
					// "binary": the part carries the file's own bytes (audio, which would
					// grow by a third as base64); the others carry text.
					return {
						type: kind,
						// The part itself, never read here: the one read is the upload's own.
						blob: kind === "binary" ? file : undefined,
						value: kind === "binary" ? "" : await file.text(),
						mime: file.type,
						name: name.join(";"),
					};
				})
		);

		refuseTooLong(newPrompt, httpRefusal);

		// each file is either:
		// base64 string requiring upload to the server
		// hash pointing to an existing file
		const hashFiles =
			inputFiles?.flatMap((file) =>
				file.type === "hash" ? [{ ...file, type: "hash" as const }] : []
			) ?? [];
		const b64Files =
			inputFiles
				?.filter((file) => file.type !== "hash")
				.map((file) => {
					return new File([file.blob ?? Buffer.from(file.value, "base64")], file.name, {
						type: file.mime,
					});
				}) ?? [];

		// check sizes
		// todo: make configurable
		// 30 MB for every type but audio, which may be what the gateway transcribes (25 MB).
		for (const file of b64Files) {
			const refusal = attachmentSizeRefusal(file);
			if (refusal) error(413, refusal);
		}

		// The token goes with it: a document attachment is extracted through the
		// gateway at upload, as the person who attached it, so what reads their
		// document is a model they are allowed to use and the page is billed to
		// them rather than to the deployment.
		// The user's own default reader for these uploads (unset: the deployment's).
		const reader =
			b64Files.length + hashFiles.length > 0 ? await userDocumentReader(locals) : undefined;
		const uploadedFiles = await Promise.all([
			uploadMessageFiles(b64Files, conv, locals.token, reader).catch((err) => {
				// Past its limit once the bytes say what it is (not what was declared).
				if (err instanceof AttachmentTooLargeError) error(413, err.message);
				if (err instanceof UnsupportedAttachmentError) error(415, err.message);
				throw err;
			}),
			// A file sent back by reference takes what the server recorded for it.
			resolveHashFiles(hashFiles, conv, locals.token, reader),
		]).then(([uploaded, resolved]) => [...uploaded, ...resolved]);

		return uploadedFiles;
	};

	// How many messages the conversation held: what this send adds comes after them.
	const storedCount = conv.messages.length;
	const ip = getClientAddress();
	const turn = await prepareTurn({
		locals,
		ip,
		conv,
		input: {
			parentId: messageId,
			isRetry,
			prompt: newPrompt,
			dictated,
			resumeElicitationId,
			userMessageId: proposedUserId,
			assistantMessageId: proposedAssistantId,
			generationId,
			timezone,
			location,
			// The browser runs Python in the page.
			clientAbilities: ["python"],
		},
		attachments,
		refuse: httpRefusal,
	});
	await storeTurn(turn, storedCount, httpRefusal);

	let doneStreaming = false;
	let clientDetached = false;
	let controller: ReadableStreamDefaultController;

	/** The run's updates as JSON lines, while the browser is there to read them. */
	const sink = {
		event(event: MessageUpdate) {
			// Avoid remote keylogging attack executed by watching packet lengths
			// by padding the text with null chars to a fixed length
			// https://cdn.arstechnica.net/wp-content/uploads/2024/03/LLM-Side-Channel.pdf
			if (event.type === MessageUpdateType.Stream) {
				event = { ...event, token: event.token.padEnd(16, "\0") };
			}

			if (clientDetached) return;
			try {
				controller.enqueue(JSON.stringify(event) + "\n");
				if (event.type === MessageUpdateType.FinalAnswer) {
					controller.enqueue(" ".repeat(4096));
				}
			} catch {
				clientDetached = true;
				logger.info({ conversationId: id }, "Client detached during message streaming");
			}
		},
	};
	const run = createTurnRun(turn, { locals, ip, promptedAt, sink });

	// we now build the stream
	const stream = new ReadableStream({
		async start(streamController) {
			controller = streamController;
			await run.begin();
			await run.run();

			// used to detect if cancel() is called bc of interrupt or just because the connection closes
			doneStreaming = true;
			if (!clientDetached) {
				controller.close();
			}
		},
		async cancel() {
			if (doneStreaming) return;
			clientDetached = true;
			await run.checkpoint();
		},
	});

	// Todo: maybe we should wait for the message to be saved before ending the response - in case of errors
	return new Response(stream, {
		headers: {
			"Content-Type": "application/jsonl",
		},
	});
}

export async function DELETE({ locals, params }) {
	const convId = new ObjectId(params.id);

	const conv = await collections.conversations.findOne({
		_id: convId,
		...ownerCondition(locals),
	});

	if (!conv) {
		error(404, "Conversation not found");
	}

	await collections.conversations.deleteOne({ _id: conv._id });
	await deleteConversationStorage(conv._id);
	ringChats(locals);

	return new Response();
}

export async function PATCH({ request, locals, params }) {
	const body = await request.json();
	const values = z
		.object({
			title: z.string().trim().min(1).max(100).optional(),
			model: z.string().optional(),
			webSearch: z.boolean().optional(),
			toolApprovalOverride: z.enum(["always-allow", "manual"]).optional(),
			reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
		})
		.parse(body);

	// Validated here rather than trusted from the body: shape, count and —
	// unlike a project create — reach, because this is a live attach from a
	// picker the client has just shown (see parseAttachedKnowledgeBaseIds).
	const knowledgeBaseIds = await parseAttachedKnowledgeBaseIds(
		(body as { knowledgeBaseIds?: unknown }).knowledgeBaseIds,
		locals
	);

	const convId = new ObjectId(params.id);

	const conv = await collections.conversations.findOne({
		_id: convId,
		...ownerCondition(locals),
	});

	if (!conv) {
		error(404, "Conversation not found");
	}

	if (
		values.model !== undefined &&
		values.model !== conv.model &&
		!(await isSelectableModel(values.model, await conversationOwnerFilter(conv), (id) =>
			isSelectableCatalogueId(locals, id, (i) => validModelIdSchema.safeParse(i).success)
		))
	) {
		error(400, "Invalid model ID");
	}

	await applyConversationSettings(
		{ _id: convId },
		{
			...values,
			...(knowledgeBaseIds !== undefined ? { knowledgeBaseIds } : {}),
		}
	);

	return new Response();
}
