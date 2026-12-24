import { createHash } from "node:crypto";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { MessageFile } from "#lib/types/Message.ts";
import { sha256 } from "#lib/utils/sha256.ts";
import { fileTypeFromBuffer } from "file-type";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { nextVersionNumber } from "#lib/server/execution/fileVersions.ts";
import { transcribeAudio } from "#lib/server/transcription.ts";
import {
	MAX_ATTACHMENT_BYTES,
	MAX_AUDIO_ATTACHMENT_BYTES,
	maxAttachmentBytesFor,
} from "#lib/constants/mime.ts";
import { transcriptionFilename } from "./audioAttachment";
import { classifyUpload, UNSUPPORTED_UPLOAD_MESSAGE } from "./classifyUpload";
import { extractDocument, isExtractableDocument, type Extraction } from "./extractDocument";

/** One blob-store entry, resolved when the write has actually landed. */
export async function store(
	name: string,
	bytes: Buffer,
	metadata: Record<string, string | number>
): Promise<void> {
	await collections.blobStore.put("files", { filename: name, metadata }, bytes);
}

/**
 * Store one attachment, and — if it is a document — the text of it.
 *
 * The extraction happens here, at upload, and never again: `/v1/ocr` is priced
 * per page, so reading the same twelve-page PDF on every turn would charge for
 * it on every turn. The text goes in beside the bytes as its own entry, named
 * on the returned `MessageFile`.
 *
 * A failed extraction does **not** fail the upload. The attachment is stored
 * either way and simply carries no text, which the prompt then says out loud —
 * losing somebody's file because its text could not be read is the worse of
 * the two outcomes, and `extractDocument` logs which reason it was.
 */
export async function uploadFile(
	file: File,
	conv: Conversation,
	token?: string,
	options?: UploadOptions
): Promise<MessageFile> {
	const stored = await writeAttachment(file, conv._id.toString(), token, undefined, options);
	// An attachment whose name already has versions in this conversation (files
	// produced or earlier attachments under it) takes the next free number at
	// upload, so every version of the name keeps a single number and `version:
	// N` resolves without ambiguity. Nothing stored under the name yet means
	// version 1, which needs no record.
	const version = await nextVersionNumber(conv._id, file.name);
	return version > 1 ? { ...stored, version } : stored;
}

export interface UploadOptions {
	/**
	 * A PDF read by the local reader comes back with its pages that have no
	 * text as images, stored as attachments of the conversation
	 * (`MessageFile.pageImages`). Chat sets it: a chat has a model that can be
	 * sent them, now or after a switch.
	 */
	pageImages?: boolean;
	/** The uploader's own default document reader; absent is the deployment's. */
	readerModel?: string | null;
	/** `readerModel` is a local reader. */
	readerLocal?: boolean;
	/**
	 * Store audio as it is, with no transcription (a metered call): for a file nobody attached, such
	 * as one a browser downloaded.
	 */
	skipTranscription?: boolean;
	/**
	 * The most bytes the caller accepts, in place of the 30 MB attachment limit: the browser's file
	 * limit (an operator's setting, 100 MB by default). A document or recording is still held to
	 * `MAX_ATTACHMENT_BYTES` (30 MB, the attachment limit): the limit is the same cap as chat uploads,
	 * not a limit of the reader, which runs on the stored attachment.
	 */
	maxBytes?: number;
}

/**
 * What an owner-keyed entry carries beyond chat's `{conversation, mime}`: the
 * message it was sent with, and enough of the `MessageFile` to rebuild it
 * from the bucket alone (`attachmentStore.findAttachments`). The extracted-text
 * entry names the bytes it was read out of, so a lookup can pair the two.
 */
export interface AttachmentTag {
	messageId: string;
	/** Which send stored it, so that a refused one can remove its own copies and no others. */
	take?: string;
}

/**
 * What `uploadFile` does, for any owner key rather than only a conversation
 * id — the one writer both chat and the owner-keyed store
 * (`attachmentStore.ts`) go through, so a file sent to an agent is stored,
 * named and extracted exactly as a file sent to a chat is.
 *
 * Chat passes no `tag`, so a conversation's entries stay `{conversation,
 * mime}`, byte for byte.
 */
/** A file whose bytes are past the limit of what they turned out to be (the route answers 413). */
export class AttachmentTooLargeError extends Error {
	readonly status = 413;
	constructor(message: string) {
		super(message);
		this.name = "AttachmentTooLargeError";
	}
}

/** A file that is not text, an image, a document or audio (the route answers 415). */
export class UnsupportedAttachmentError extends Error {
	readonly status = 415;
	constructor(message = UNSUPPORTED_UPLOAD_MESSAGE) {
		super(message);
		this.name = "UnsupportedAttachmentError";
	}
}

/**
 * The key a file is stored under. Text that decodes cleanly keeps the hash of
 * its decoded text, as before, so a file stored earlier is still found under
 * the same key; bytes that are not valid UTF-8 (images, PDFs, audio) are
 * hashed as bytes, where hashing the lossy decoding would make different
 * files share a key.
 */
export async function contentHash(bytes: ArrayBuffer): Promise<string> {
	try {
		return await sha256(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
	}
}

export async function writeAttachment(
	file: File,
	ownerKey: string,
	token?: string,
	tag?: AttachmentTag,
	options?: UploadOptions
): Promise<MessageFile> {
	return writeAttachmentBytes(
		{ name: file.name, type: file.type },
		await file.arrayBuffer(),
		ownerKey,
		token,
		tag,
		options
	);
}

/**
 * `writeAttachment` for bytes already in memory: a caller that has the file as one buffer (the
 * browser's download, pulled in chunks) hands it over without making a `File` of it, which would
 * copy it twice more.
 */
export async function writeAttachmentBytes(
	file: { name: string; type: string },
	bytes: ArrayBuffer,
	ownerKey: string,
	token?: string,
	tag?: AttachmentTag,
	options?: UploadOptions
): Promise<MessageFile> {
	let buffer = bytes;

	// What the bytes are decides everything (`classifyUpload`): text of any
	// extension, a document, audio or an image. Any other binary is refused.
	// The one type it names is used for the deciding, the stored entry and the
	// `MessageFile` alike (a legacy `.doc` saved as `.docx` sniffs as a compound
	// file while the browser says "docx"; the two used to disagree).
	const sniffedOnly = (await fileTypeFromBuffer(buffer))?.mime;
	const sniffed = sniffedOnly ?? file.type;
	const classified = await classifyUpload(file.name, file.type, new Uint8Array(buffer));
	if (classified.kind === "unsupported") throw new UnsupportedAttachmentError(classified.message);
	// UTF-16 text is stored as UTF-8, the encoding the prompt reads it in.
	if (classified.kind === "text" && classified.bytes) {
		buffer = classified.bytes.buffer.slice(
			classified.bytes.byteOffset,
			classified.bytes.byteOffset + classified.bytes.byteLength
		) as ArrayBuffer;
	}
	const sha = await contentHash(buffer);
	const audio = classified.kind === "audio" ? classified.mime : null;
	const mime = classified.mime;

	// The size limit follows what the bytes are, not what the client declared:
	// a 24 MB PDF sent as `audio/mpeg` is a PDF, and a PDF is capped at the 30 MB attachment limit.
	const limit = options?.maxBytes ?? maxAttachmentBytesFor(mime);
	if (!audio && buffer.byteLength > limit) {
		throw new AttachmentTooLargeError(
			`${file.name} is too large: files are limited to ${Math.floor(limit / 1024 / 1024)} MB.`
		);
	}
	if (
		options?.maxBytes !== undefined &&
		(audio || isExtractableDocument(mime)) &&
		buffer.byteLength > MAX_ATTACHMENT_BYTES
	) {
		throw new AttachmentTooLargeError(
			`${file.name} is a ${audio ? "recording" : "document"} of ${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB, over the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB attachment limit.`
		);
	}

	let extracted: Extraction | undefined;
	let audioFacts: MessageFile["audio"];
	if (audio && options?.skipTranscription) {
		// Stored as it is: nobody asked for a transcript of this file.
	} else if (audio) {
		// Transcribed here, once, as the user: `/v1/audio/transcriptions` is
		// priced per minute, so reading it again each turn would pay again.
		const heard = await transcribeAudio({
			bytes: buffer,
			mime: audio,
			filename: transcriptionFilename(file.name, audio),
			token,
			// The gateway's own cap: audio attachments go up to 25 MB.
			maxBytes: MAX_AUDIO_ATTACHMENT_BYTES,
		});
		if (!heard.ok) {
			extracted = { ok: false, kind: heard.kind, reason: heard.reason, status: heard.status };
		} else if (!heard.text) {
			extracted = {
				ok: false,
				kind: "empty",
				status: 422,
				reason: "The transcription model found no speech in this recording.",
			};
		} else {
			extracted = { ok: true, text: heard.text, pages: 0 };
			audioFacts = {
				...(heard.durationSeconds ? { durationSeconds: heard.durationSeconds } : {}),
				...(heard.language ? { language: heard.language } : {}),
			};
		}
		if (!extracted.ok) {
			logger.warn(
				{ filename: file.name, mime, kind: extracted.kind, status: extracted.status },
				"attachment_transcript_unavailable: stored without a transcript"
			);
		}
	} else if (isExtractableDocument(mime)) {
		extracted = await extractDocument({
			bytes: buffer,
			mime,
			filename: file.name,
			token,
			// Page images are a chat feature: only there is there a model to read them.
			pageImages: !tag && options?.pageImages,
			readerModel: options?.readerModel,
			readerLocal: options?.readerLocal,
		});
		// A failed extraction does not fail the upload — the attachment is stored
		// without text either way, and carries the reason on its `MessageFile`.
		if (!extracted.ok) {
			logger.warn(
				{
					filename: file.name,
					mime,
					sniffed,
					declared: file.type,
					kind: extracted.kind,
					status: extracted.status,
					reason: extracted.reason,
				},
				"attachment_text_unavailable: stored without text"
			);
		}
	} else if (looksLikeDocument(file.name)) {
		logger.info(
			{ filename: file.name, sniffed, declared: file.type },
			"document_extraction_skipped: the bytes are not a type a reader takes"
		);
	}

	await store(`${ownerKey}-${sha}`, Buffer.from(buffer), {
		conversation: ownerKey,
		mime,
		...(tag
			? {
					messageId: tag.messageId,
					...(tag.take ? { take: tag.take } : {}),
					sha,
					name: file.name,
					declaredMime: file.type,
					...(extracted && !extracted.ok
						? { extractionKind: extracted.kind, extractionReason: extracted.reason }
						: {}),
				}
			: {}),
		// A privacy-withheld file is marked on the stored bytes themselves, so
		// every reader of them (`downloadFile`, `openFile`) refuses, whatever
		// record a caller holds.
		...(extracted && !extracted.ok && extracted.withheld
			? {
					withheldRule: extracted.withheld.rule,
					...(extracted.withheld.pipeline ? { withheldPipeline: extracted.withheld.pipeline } : {}),
				}
			: {}),
	});

	const stored: MessageFile = { type: "hash", value: sha, mime, name: file.name };
	if (!extracted) return stored;
	if (!extracted.ok) {
		return {
			...stored,
			extractionError: { kind: extracted.kind, reason: extracted.reason },
			...(extracted.withheld ? { withheld: extracted.withheld } : {}),
		};
	}

	// The text gets its own hash, over the text: attachments of the same
	// document already share the bytes entry by sha, and the text entry should
	// behave the same way rather than being keyed on the document it came from.
	const textSha = await sha256(extracted.text);
	await store(`${ownerKey}-${textSha}`, Buffer.from(extracted.text, "utf-8"), {
		conversation: ownerKey,
		mime: "text/markdown",
		...(tag
			? {
					messageId: tag.messageId,
					...(tag.take ? { take: tag.take } : {}),
					sha: textSha,
					extractedFrom: sha,
					pages: extracted.pages,
					...(audioFacts?.durationSeconds ? { audioSeconds: audioFacts.durationSeconds } : {}),
					...(audioFacts?.language ? { language: audioFacts.language } : {}),
				}
			: {}),
	});
	const withText: MessageFile = {
		...stored,
		extracted: { value: textSha, pages: extracted.pages },
		...(extracted.readerModel ? { readerModel: extracted.readerModel } : {}),
		...(extracted.readerFallback ? { readerFallback: true } : {}),
		...(audioFacts && Object.keys(audioFacts).length ? { audio: audioFacts } : {}),
	};
	if (!extracted.scan) return withText;

	// Pages without text, rendered as images. Each is an attachment of the
	// conversation like any uploaded image — same owner tag, so deleting the
	// conversation and the orphan sweep take them with it — named by the hash
	// of its bytes. Stored whatever model the conversation has: which model gets
	// them or only the note is decided on each turn, so a later switch either
	// way just works.
	const files: { page: number; value: string; mime: string }[] = [];
	const written = new Set<string>();
	for (const image of extracted.scan.images) {
		const imageSha = createHash("sha256").update(image.bytes).digest("hex");
		// Two pages with the same bytes (blank sheets) are one stored entry,
		// listed twice so the model still gets both pages.
		if (!written.has(imageSha)) {
			written.add(imageSha);
			await store(`${ownerKey}-${imageSha}`, image.bytes, {
				conversation: ownerKey,
				mime: image.mime,
			});
		}
		files.push({ page: image.page, value: imageSha, mime: image.mime });
	}
	return {
		...withText,
		pageImages: {
			files,
			pageCount: extracted.scan.pageCount,
			scannedTotal: extracted.scan.scannedTotal,
			truncated: extracted.scan.truncated,
		},
	};
}

/** A name that says "document", for the log line of a skip that is worth a line. */
function looksLikeDocument(name: string): boolean {
	return /\.(pdf|docx?|xlsx?|pptx?|od[tsp]|epub|rtf)$/i.test(name);
}
