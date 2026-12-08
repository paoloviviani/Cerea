import { fileTypeFromBuffer } from "file-type";
import type { ObjectId } from "mongodb";
import { createDocument, isDocumentsConfigured } from "$lib/server/documents/client";
import { convertHtmlToPdf, isGotenbergEnabled, markdownToHtml } from "$lib/server/office/gotenberg";
import { downloadFile } from "$lib/server/files/downloadFile";
import { parseFileRef } from "$lib/utils/documentFiles";

/** Thrown when this deployment cannot make the file (no document service). */
export class ExportUnavailableError extends Error {}

const REF = /!\[([^\]]*)\]\(\s*(cerea-file:[0-9a-f]{64})\s*\)/g;
const WORD_IMAGES = new Set(["image/png", "image/jpeg", "image/gif"]);

async function picture(conversationId: ObjectId, reference: string) {
	const sha = parseFileRef(reference);
	if (!sha) return undefined;
	try {
		const file = await downloadFile(sha, conversationId, { raw: true });
		if (!file.bytes) return undefined;
		const mime = (await fileTypeFromBuffer(file.bytes))?.mime ?? file.mime;
		return { bytes: file.bytes, mime };
	} catch {
		return undefined;
	}
}

/** The Markdown with stored pictures turned into `data:` images (what Chromium can load). */
async function inlinePictures(conversationId: ObjectId, markdown: string): Promise<string> {
	let out = markdown;
	for (const m of markdown.matchAll(REF)) {
		const found = await picture(conversationId, m[2]);
		const replacement = found
			? `![${m[1]}](data:${found.mime};base64,${found.bytes.toString("base64")})`
			: `${m[1]}`;
		out = out.replace(m[0], () => replacement);
	}
	return out;
}

/** Word: pictures as image parts of the document service (png, jpeg, gif); others become their alt text. */
async function pictureParts(conversationId: ObjectId, markdown: string) {
	const images: Array<{ name: string; bytes: Buffer }> = [];
	let out = markdown;
	let n = 0;
	for (const m of markdown.matchAll(REF)) {
		const found = await picture(conversationId, m[2]);
		let replacement = m[1];
		if (found && WORD_IMAGES.has(found.mime) && images.length < 20) {
			const name = `picture-${++n}.${found.mime.split("/")[1].replace("jpeg", "jpg")}`;
			images.push({ name, bytes: found.bytes });
			replacement = `![${m[1]}](${name})`;
		}
		out = out.replace(m[0], () => replacement);
	}
	return { markdown: out, images };
}

/**
 * The bytes of a document as Word or PDF. Word is the document service's `markdown` shorthand; PDF
 * is Gotenberg's Chromium over the chat's Markdown rendering where deployed, else the service's
 * own PDF. This is the one place the conversion is chosen: the exports work (#535) hardens it.
 */
export async function makeDocumentFile(args: {
	conversationId: ObjectId;
	markdown: string;
	title?: string;
	format: "docx" | "pdf";
	fileName: string;
	signal?: AbortSignal;
}): Promise<{ bytes: Buffer; contentType: string }> {
	const { conversationId, format } = args;
	if (format === "pdf" && isGotenbergEnabled()) {
		const html = markdownToHtml(await inlinePictures(conversationId, args.markdown));
		const bytes = await convertHtmlToPdf(html, { title: args.title, signal: args.signal });
		return { bytes, contentType: "application/pdf" };
	}
	if (!isDocumentsConfigured()) throw new ExportUnavailableError();
	const { markdown, images } = await pictureParts(conversationId, args.markdown);
	const made = await createDocument(
		{ format, spec: { markdown, title: args.title }, file_name: args.fileName },
		images,
		undefined,
		{ signal: args.signal }
	);
	return { bytes: made.bytes, contentType: made.content_type };
}
