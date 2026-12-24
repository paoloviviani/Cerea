/**
 * Reading a document on someone's behalf: the helper the standalone Document extraction tool uses,
 * UI-independent like `transcribeFileForUser`: bytes in, a result out, never thrown.
 *
 * It is the chat's extraction path (`files/extractDocument.ts`: the same reader resolution, privacy
 * routing and gateway call, as the user, so metering and access groups apply as for an upload),
 * wrapped in what a standalone page needs: sniff what the bytes are (never the name or a declared
 * type), refuse what the reader cannot take or what is over the 30 MB cap, honour a page range only
 * where the reader can select pages (a reader that cannot reads, and bills, the whole document, as
 * `doc_extract` does), and say so in the result.
 *
 * Nothing is stored: the file and its text live for the request.
 */
import { createHash } from "node:crypto";
import { fileTypeFromBuffer } from "file-type";
import { maxAttachmentBytesFor } from "#lib/constants/mime.ts";
import {
	directOcrConfigured,
	documentMime,
	extractDocument,
	isExtractableDocument,
	readerSelectsPages,
	resolvedReader,
	NO_READER_MESSAGE,
} from "#lib/server/files/extractDocument.ts";
import { pdfPageCount } from "#lib/server/files/pdfPageCount.ts";
import type { ExtractionFailureKind, WithheldByPrivacy } from "#lib/types/Message.ts";

/** Pages one standalone read may name (a range, not a loop guard: the reader bills per page). */
export const EXTRACT_MAX_SELECTED_PAGES = 500;

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export const SUPPORTED_DOCUMENT_TEXT =
	"PDF, Word, Excel, PowerPoint, OpenDocument and EPUB files, and PNG, JPEG or WebP images";

export interface ExtractFileInput {
	/** The user's gateway token: the call is made, metered and routed as them. */
	token: string | undefined;
	bytes: Uint8Array | ArrayBuffer;
	/** The file's name, used for the extension of a container whose bytes do not say what it is. */
	name: string;
	/** 1-based pages of a PDF to read. Honoured only where the reader selects pages. */
	pages?: number[];
	/** A reader (gateway OCR model id) the user picked; one they may not use falls back to the default. */
	readerModel?: string | null;
	/** A cap below the document limit. */
	maxBytes?: number;
	/** Aborted when the caller gives the read up: the call to the reader ends, and this throws. */
	signal?: AbortSignal;
}

export type FileExtraction =
	| {
			ok: true;
			text: string;
			/** Pages the reader processed (the whole document when it read it whole). */
			pages: number;
			/** The reader that produced the text, when known. */
			reader?: string;
			/** The type the bytes sniffed as. */
			mime: string;
			sha256: string;
			/** Only the requested pages were read (and billed). */
			pagesSelected: boolean;
			/**
			 * A range was asked for and the reader read (and billed) the whole document anyway. When it
			 * answered per page the text is cut to the range; `pagesIgnored` says it could not be cut.
			 */
			wholeRead: boolean;
			/** The range could not be applied to the text: the reader gave one block with no pages. */
			pagesIgnored: boolean;
			/** The reader returned the document as one block with no page boundaries. */
			unpaged: boolean;
			/** The chosen reader was not available, so the default read it. */
			readerFallback: boolean;
	  }
	| {
			ok: false;
			kind: ExtractionFailureKind;
			reason: string;
			status: number;
			withheld?: WithheldByPrivacy;
			/** `reason` quotes the gateway or provider, which only the web interface may show. */
			gatewayText?: boolean;
	  };

function fail(
	kind: ExtractionFailureKind,
	status: number,
	reason: string
): Extract<FileExtraction, { ok: false }> {
	return { ok: false, kind, status, reason };
}

/** The type to treat the bytes as, or null when no reader takes them. */
export async function classifyDocument(bytes: Uint8Array, name: string): Promise<string | null> {
	const sniffed = (await fileTypeFromBuffer(bytes))?.mime ?? "";
	const mime = documentMime(sniffed, name);
	if (isExtractableDocument(mime)) return mime;
	if (IMAGE_MIMES.has(mime)) return mime;
	return null;
}

/**
 * One document's text, as the user. Every failure comes back as `{ ok: false }` with a sentence
 * meant for the user: a missing credential, no reader, an unsupported type, too large, a page that
 * does not exist, a privacy rule, the reader failing, no text. Only an aborted `signal` throws.
 */
export async function extractDocumentForUser(input: ExtractFileInput): Promise<FileExtraction> {
	input.signal?.throwIfAborted();
	const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
	if (!input.token) {
		return fail(
			"no-credential",
			401,
			"The document cannot be read because your sign-in is incomplete. Sign out and back in."
		);
	}
	const mime = await classifyDocument(bytes, input.name);
	const cap = Math.min(input.maxBytes ?? Infinity, maxAttachmentBytesFor(mime ?? "", input.name));
	if (bytes.byteLength > cap) {
		const mb = Math.floor(cap / 1024 / 1024);
		return fail(
			"unsupported",
			413,
			`"${input.name}" is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB: documents are limited to ${mb} MB.`
		);
	}
	if (!mime) {
		return fail(
			"unsupported",
			415,
			`"${input.name}" is not a document the reader takes. Supported: ${SUPPORTED_DOCUMENT_TEXT}.`
		);
	}
	// A direct OCR endpoint reads PDFs only; images need a gateway reader.
	if (IMAGE_MIMES.has(mime) && directOcrConfigured()) {
		return fail(
			"unsupported",
			415,
			`"${input.name}" is an image, and this deployment's document reader reads PDFs only.`
		);
	}

	const reader = await resolvedReader({
		token: input.token,
		readerModel: input.readerModel,
		mime,
	}).catch(() => null);
	if (!reader) return fail("no-reader", 503, NO_READER_MESSAGE);

	let pages = input.pages?.length ? [...new Set(input.pages)].sort((a, b) => a - b) : undefined;
	if (pages && mime === "application/pdf") {
		const total = await pdfPageCount(bytes);
		const outside = total ? pages.filter((n) => n > total) : [];
		if (total && outside.length > 0) {
			return fail(
				"unsupported",
				422,
				`"${input.name}" has ${total} page${total === 1 ? "" : "s"}; there is no page ${outside.join(", ")}.`
			);
		}
	}
	// A range is for a PDF read by a reader that takes a selection; any other read is the whole
	// document, and the result says so rather than pretending.
	const selects =
		pages !== undefined && (await readerSelectsPages(input.token, reader, mime).catch(() => false));
	if (!selects && pages) pages = undefined;

	const copy = bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength
	) as ArrayBuffer;
	const read = await extractDocument({
		bytes: copy,
		mime,
		filename: input.name,
		token: input.token,
		readerModel: input.readerModel,
		...(selects && pages ? { pages } : {}),
		...(input.signal ? { signal: input.signal } : {}),
	});
	if (!read.ok) {
		return {
			ok: false,
			kind: read.kind,
			reason: read.reason,
			status: read.status,
			...(read.withheld ? { withheld: read.withheld } : {}),
			...(read.gatewayText ? { gatewayText: true } : {}),
		};
	}
	const asked = input.pages?.length ? [...new Set(input.pages)].sort((a, b) => a - b) : undefined;
	const wholeRead = Boolean(asked) && read.pagesSelected !== true;
	// A reader that cannot select pages still answered per page: show the ones asked for.
	let text = read.text;
	if (wholeRead && asked && read.pageEntries) {
		const want = new Set(asked);
		const cut = read.pageEntries
			.filter((entry) => want.has(entry.page) && entry.text.trim())
			.map((entry) => entry.text)
			.join("\n\n");
		if (cut) text = cut;
	}
	const cutToRange = wholeRead && Boolean(read.pageEntries);
	return {
		ok: true,
		text,
		pages: read.pages,
		...(read.readerModel ? { reader: read.readerModel } : {}),
		mime,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		pagesSelected: read.pagesSelected === true,
		wholeRead,
		pagesIgnored: wholeRead && !cutToRange,
		unpaged: read.unpaged === true,
		readerFallback: read.readerFallback === true,
	};
}
