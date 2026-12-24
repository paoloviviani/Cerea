import type { Message, MessageFile } from "#lib/types/Message.ts";
import type { EndpointMessage } from "./endpoints";
import { downloadFile, storedSizes } from "../files/downloadFile";
import { documentMime, isExtractableDocument } from "../files/extractDocument";
import { missingTextNotice, withheldNotice } from "../files/missingTextNotice";
import { scanNotice, wordScanMarkers } from "../files/scanNotice";
import { isAudioFile, labelledTranscript, missingTranscriptNotice } from "../files/audioAttachment";
import { mountPlanByHash } from "#lib/utils/execution/attachmentNames.ts";
import {
	isTextFile,
	classifyContent,
	largeContentThresholdChars,
	pickLargest,
} from "../textGeneration/utils/largeContent";
import type { ObjectId } from "mongodb";

export async function preprocessMessages(
	messages: Message[],
	convId: ObjectId,
	/** The turn's model reads images (`modelReadsImages`); decides what a scanned PDF becomes. */
	canReadImages = false,
	/**
	 * Every message of the conversation, not just this branch: where an
	 * attachment is mounted in the sandbox is decided over all of them
	 * (`planAttachments`), the same list the browser mounts from.
	 */
	conversationMessages: Message[] = messages,
	/** The turn's model window in tokens, when known: what "too large to inline" is judged against. */
	contextLengthTokens?: number,
	/**
	 * Set where code runs in a server sandbox, with the turn's message: the paths are then those of
	 * what is staged there.
	 */
	serverSandbox?: { messageId?: string }
): Promise<EndpointMessage[]> {
	const mounts = async () =>
		serverSandbox
			? stagedMountNames(convId, serverSandbox.messageId, conversationMessages)
			: mountNamesFor(conversationMessages, convId);
	return Promise.resolve(messages)
		.then(async (msgs) => downloadFiles(msgs, convId, canReadImages, await mounts()))
		.then((msgs) => markLargeContent(msgs, contextLengthTokens))
		.then((msgs) => injectClipboardFiles(msgs))
		.then(stripEmptyInitialSystemMessage);
}

/**
 * Where each attachment of the conversation will be in the sandbox, for the
 * ones the browser will actually mount: the stored sizes decide, against the
 * same caps the mounter applies.
 */
export async function mountNamesFor(
	messages: Message[],
	convId: ObjectId
): Promise<Map<string, { name: string; textName?: string }>> {
	const files = messages.flatMap((message) => message.files ?? []);
	const hashes = files.flatMap((file) =>
		file.type === "hash" ? [file.value, ...(file.extracted ? [file.extracted.value] : [])] : []
	);
	return mountPlanByHash(files, await storedSizes([...new Set(hashes)], convId));
}

/** As `mountNamesFor`, for what a server sandbox holds on the branch of `messageId`. */
export async function stagedMountNames(
	convId: ObjectId,
	messageId: string | undefined,
	messages: Message[]
): Promise<Map<string, { name: string; textName?: string }>> {
	const names = new Map<string, { name: string; textName?: string }>();
	if (!messages.some((message) => message.files?.length)) return names;
	const { attachmentsToStage } = await import("../codeExecution/sandboxStage");
	for (const { name, attachment } of await attachmentsToStage(convId, messageId)) {
		if (!attachment) continue;
		const mount = names.get(attachment.hash);
		if (!attachment.text) names.set(attachment.hash, { name });
		else if (mount) mount.textName = name;
	}
	return names;
}

/**
 * One stored attachment, as the model should see it.
 *
 * A document — a PDF, a `.docx` — is bytes no model reads, so what goes into
 * the prompt is the text the gateway's extractor read out of it at upload
 * time, fetched by the hash on `extracted` and handed over as
 * `text/markdown`. The existing text path in `prepareFiles` then inlines it
 * under the document's own name, so nothing downstream needs to know that
 * extraction happened.
 *
 * When there is no text — no reader configured, a scan with no text layer,
 * an extractor that refused — the model gets **a sentence saying so, and which
 * of those it was** (`missingTextNotice`), in place of the document. That is the whole reason this is not simply a filter: an
 * attachment dropped silently makes the assistant answer as though nothing was
 * attached, and the person watching it sees their file in the transcript and
 * an answer that ignores it.
 */
async function resolveFile(
	file: Message["files"] extends (infer F)[] | undefined ? F : never,
	convId: ObjectId,
	canReadImages: boolean
) {
	if (file.withheld) {
		return [
			{
				type: "base64" as const,
				name: file.name,
				mime: "text/markdown",
				value: Buffer.from(withheldNotice(file.name, file.withheld), "utf-8").toString("base64"),
			},
		];
	}
	if (file.pageImages && file.extracted) {
		return resolveWithPages(file, file.extracted, file.pageImages, convId, canReadImages);
	}
	return [await resolveOne(file, convId)];
}

/**
 * A PDF with pages that were pictures, read at upload: the page-ordered text,
 * worded for this turn's model, and — only for one that reads images — the
 * pages themselves, in page order, as the same files an uploaded image is, so
 * they take the same route through `prepareFiles` (resizing, limits). Judged
 * per turn, not at upload: switch to a model that cannot read images and the
 * pages stay stored but are not sent, and the text says so; switch back and
 * they are sent again.
 */
async function resolveWithPages(
	file: MessageFile,
	extracted: NonNullable<MessageFile["extracted"]>,
	scan: NonNullable<MessageFile["pageImages"]>,
	convId: ObjectId,
	canReadImages: boolean
) {
	const stored = await downloadFile(extracted.value, convId);
	const text = Buffer.from(stored.value, "base64").toString("utf-8");
	const body = `${scanNotice(file.name, scan, canReadImages)}\n\n${wordScanMarkers(text, canReadImages)}`;
	const document = {
		type: "base64" as const,
		name: file.name,
		mime: "text/markdown",
		value: Buffer.from(body, "utf-8").toString("base64"),
	};
	if (!canReadImages) return [document];
	const byHash = new Map<string, ReturnType<typeof downloadFile>>();
	const images = await Promise.all(
		[...scan.files]
			.sort((a, b) => a.page - b.page)
			.map((image) => {
				if (!byHash.has(image.value)) byHash.set(image.value, downloadFile(image.value, convId));
				return byHash.get(image.value) as ReturnType<typeof downloadFile>;
			})
	);
	return [document, ...images];
}

async function resolveOne(
	file: Message["files"] extends (infer F)[] | undefined ? F : never,
	convId: ObjectId
) {
	// Audio is never sent as bytes: the model reads the transcript made at
	// upload, labelled, or a sentence saying there is none.
	if (isAudioFile(file)) {
		const markdown = (body: string) => ({
			type: "base64" as const,
			name: file.name,
			mime: "text/markdown",
			value: Buffer.from(body, "utf-8").toString("base64"),
		});
		if (!file.extracted) {
			return markdown(missingTranscriptNotice(file.name, file.extractionError));
		}
		const stored = await downloadFile(file.extracted.value, convId);
		const transcript = Buffer.from(stored.value, "base64").toString("utf-8");
		return markdown(labelledTranscript(file.name, transcript, file.audio));
	}
	if (!file.extracted) {
		const downloaded = await downloadFile(file.value, convId);
		if (!isExtractableDocument(documentMime(file.mime, file.name))) return downloaded;
		return {
			type: "base64" as const,
			name: file.name,
			mime: "text/markdown",
			value: Buffer.from(missingTextNotice(file.extractionError), "utf-8").toString("base64"),
		};
	}
	const text = await downloadFile(file.extracted.value, convId);
	// The document's own name, not the text entry's: a citation should name
	// the file somebody attached.
	return { ...text, name: file.name, mime: "text/markdown" };
}

async function downloadFiles(
	messages: Message[],
	convId: ObjectId,
	canReadImages: boolean,
	mountNames: Map<string, { name: string; textName?: string }>
): Promise<EndpointMessage[]> {
	return Promise.all(
		messages.map<Promise<EndpointMessage>>((message) =>
			Promise.all(
				(message.files ?? []).map(async (file) => {
					const resolved = await resolveFile(file, convId, canReadImages);
					// The text the model reads is first; whether it is told where the
					// original lives is decided later, by whether code is on offer.
					const mount = file.type === "hash" ? mountNames.get(file.value) : undefined;
					return mount && resolved.length > 0
						? [
								{
									...resolved[0],
									mountName: mount.name,
									...(mount.textName ? { mountTextName: mount.textName } : {}),
								},
								...resolved.slice(1),
							]
						: resolved;
				})
			).then((files) => ({ ...message, files: files.flat() }))
		)
	);
}

/**
 * In each message, the text contents (attachments, extracted documents, pastes)
 * that together pass the threshold: the largest are marked `largeAsFile`, and
 * `prepareFiles` gives the model a sample and the sandbox path instead of the
 * whole text. Earlier turns are judged the same way, each by its own content.
 */
function markLargeContent(
	messages: EndpointMessage[],
	contextLengthTokens?: number
): EndpointMessage[] {
	return messages.map((message) => {
		if (message.from !== "user" || !message.files?.length) return message;
		const texts = message.files.flatMap((file, index) =>
			isTextFile(file) ? [{ index, ...classified(file) }] : []
		);
		// Without a window, a message of prose only gets the higher fallback.
		const kind = texts.every((text) => text.kind === "prose") ? "prose" : "data";
		const picked = pickLargest(
			texts.map((text) => text.length),
			largeContentThresholdChars(contextLengthTokens, kind)
		);
		if (picked.size === 0) return message;
		const large = new Set([...picked].map((at) => texts[at].index));
		return {
			...message,
			files: message.files.map((file, index) =>
				large.has(index) ? { ...file, largeAsFile: true } : file
			),
		};
	});
}

/** A text file's length in characters, and what kind of content it is. */
function classified(file: { name: string; mime: string; value: string }) {
	const text = Buffer.from(file.value, "base64").toString("utf-8");
	return { length: text.length, kind: classifyContent({ name: file.name, mime: file.mime, text }) };
}

async function injectClipboardFiles(messages: EndpointMessage[]) {
	return Promise.all(
		messages.map((message) => {
			const plaintextFiles = message.files
				?.filter((file) => file.mime === "application/vnd.chatui.clipboard" && !file.largeAsFile)
				.map((file) => Buffer.from(file.value, "base64").toString("utf-8"));

			if (!plaintextFiles || plaintextFiles.length === 0) return message;

			return {
				...message,
				content: `${plaintextFiles.join("\n\n")}\n\n${message.content}`,
				files: message.files?.filter(
					(file) => file.mime !== "application/vnd.chatui.clipboard" || file.largeAsFile
				),
			};
		})
	);
}

/**
 * Remove an initial system message if its content is empty/whitespace only.
 * This prevents sending an empty system prompt to any provider.
 */
function stripEmptyInitialSystemMessage(messages: EndpointMessage[]): EndpointMessage[] {
	if (!messages?.length) return messages;
	const first = messages[0];
	if (first?.from !== "system") return messages;

	const content = first?.content as unknown;
	const isEmpty = typeof content === "string" ? content.trim().length === 0 : false;

	if (isEmpty) {
		return messages.slice(1);
	}

	return messages;
}
