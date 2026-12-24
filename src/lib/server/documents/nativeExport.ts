/**
 * "Download as Word / PDF" for a native document (a Markdown artifact edited in the pane, C273). The exports
 * handle everything the editor does:
 *
 * - Word: the document service's `markdown` shorthand. Headings, lists, task lists (Word check boxes), tables,
 *   links, code, quotes, dividers, strikethrough, pictures, and formulas as real Word equations (OMML).
 * - PDF: Gotenberg's Chromium over the chat's own Markdown rendering (KaTeX formulas, highlighted code, task
 *   lists, pictures) where Gotenberg is deployed; otherwise the document service's PDF (formulas as pictures).
 * - Mermaid diagrams (```mermaid fences): drawn by the stack's boxed browser (`mermaidRender.ts`) and embedded
 *   as pictures, the source kept as their description, in every export (`diagrams.ts`). Where no browser is
 *   deployed, or a diagram does not parse, the fence stays a code block and `notes` says so.
 *
 * Pictures are the one thing a converter cannot find by itself. A picture's address in the Markdown is a
 * `data:` image, or a reference the caller resolves (`resolvePicture`: the editor stores pictures as files of
 * the conversation and refers to them). Every picture is fetched here, so nothing is ever loaded from the web
 * by a converter; an address on the web is refused with a message that says what to do.
 */

import { logger } from "#lib/server/logger.ts";
import {
	DocumentsError,
	createDocument,
	isDocumentsConfigured,
} from "#lib/server/documents/client.ts";
import {
	ConversionError,
	convertHtmlToPdf,
	isGotenbergEnabled,
	markdownToHtml,
} from "#lib/server/office/gotenberg.ts";
import { embedDiagrams, type DiagramRenderer } from "#lib/server/documents/diagrams.ts";

/** Pictures in one document (the document service's own cap). */
export const MAX_PICTURES = 20;
/** One picture, and all of them together. */
export const MAX_PICTURE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_PICTURE_BYTES = 20 * 1024 * 1024;
/** A converted WebP stays PNG up to this size; a larger opaque one becomes JPEG. */
const MAX_WEBP_PNG_BYTES = 2 * 1024 * 1024;
/** The Markdown itself (the document service accepts 500 000 characters). */
export const MAX_MARKDOWN_CHARS = 500_000;
/** The HTML sent to Chromium, pictures included (Gotenberg takes 32 MB per request). */
export const MAX_PDF_HTML_BYTES = 28 * 1024 * 1024;

export interface Picture {
	bytes: Uint8Array;
	/** The stored type; the bytes are sniffed anyway. */
	mime?: string;
}

/** Turns a picture reference found in the Markdown (not a `data:` image, not a web address) into bytes. */
export type ResolvePicture = (reference: string) => Promise<Picture | undefined>;

export type ExportFailure = "picture" | "too_large" | "unavailable" | "failed";

/** An export that did not produce a file; `message` is safe to show a person. */
export class ExportError extends Error {
	constructor(
		readonly kind: ExportFailure,
		message: string
	) {
		super(message);
		this.name = "ExportError";
	}
}

export interface PreparedPicture {
	name: string;
	bytes: Buffer;
	mime: "image/png" | "image/jpeg" | "image/gif";
}

/** Neither the description nor the address runs on into the next `![`: one pass over any line. */
const IMAGE_RE =
	/!\[((?:[^\]!]|!(?!\[))*)\]\(\s*<?(data:[\w.+/;:,=-]+|(?:[^)\s>!]|!(?!\[))+)>?((?:\s+"[^"]*")?)\s*\)/g;
const DATA_IMAGE_RE = /^data:image\/([A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]*)$/;
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif" } as const;

/** The Markdown without a leading front-matter block (the same rule the document service applies). */
export function stripFrontMatter(markdown: string): string {
	const lines = markdown.split(/\r?\n/);
	if (lines[0]?.trim() !== "---") return markdown;
	for (let end = 1; end < Math.min(lines.length, 30); end++) {
		if (lines[end].trim() === "---") return lines.slice(end + 1).join("\n");
	}
	return markdown;
}

/** The distinct picture references of a Markdown text, in order; fenced code is skipped. */
export function pictureReferences(markdown: string): string[] {
	const seen = new Set<string>();
	rewritePictures(markdown, (ref) => {
		seen.add(ref);
		return ref;
	});
	return [...seen];
}

/** `markdown` with each picture's address replaced by `swap(address)`; code fences are left alone. */
export function rewritePictures(markdown: string, swap: (reference: string) => string): string {
	let fenced = false;
	return markdown
		.split("\n")
		.map((line) => {
			if (/^\s*(```|~~~)/.test(line)) {
				fenced = !fenced;
				return line;
			}
			if (fenced) return line;
			return line.replace(IMAGE_RE, (_all, alt: string, url: string, title: string) => {
				return `![${alt}](${swap(url)}${title ?? ""})`;
			});
		})
		.join("\n");
}

type Sniffed = "png" | "jpeg" | "gif" | "webp" | "svg" | "other";

function sniff(bytes: Uint8Array): Sniffed {
	const head = Buffer.from(bytes.subarray(0, 512));
	if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
		return "png";
	if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
	if (["GIF87a", "GIF89a"].includes(head.subarray(0, 6).toString("latin1"))) return "gif";
	if (
		head.subarray(0, 4).toString("latin1") === "RIFF" &&
		head.subarray(8, 12).toString("latin1") === "WEBP"
	)
		return "webp";
	if (/<svg|<\?xml/i.test(head.toString("latin1"))) return "svg";
	return "other";
}

/** A WebP picture as PNG, or as JPEG when that PNG is large (a photo) and nothing shows through. */
async function fromWebp(
	bytes: Uint8Array,
	what: string
): Promise<{ bytes: Buffer; mime: "image/png" | "image/jpeg" }> {
	try {
		const { default: sharp } = await import("sharp");
		const image = sharp(Buffer.from(bytes), { limitInputPixels: 40_000_000 });
		const png = await image.png().toBuffer();
		if (png.byteLength > MAX_WEBP_PNG_BYTES && (await image.stats()).isOpaque) {
			return { bytes: await image.jpeg({ quality: 90 }).toBuffer(), mime: "image/jpeg" };
		}
		return { bytes: png, mime: "image/png" };
	} catch (err) {
		logger.warn({ err }, "native_export_picture_convert_failed");
		throw new ExportError("picture", `The picture ${what} could not be read; it may be damaged.`);
	}
}

async function fetchPicture(
	reference: string,
	resolve: ResolvePicture | undefined
): Promise<Uint8Array> {
	const data = DATA_IMAGE_RE.exec(reference);
	if (data) {
		if (data[2].length > Math.ceil((MAX_PICTURE_BYTES * 4) / 3) + 8) {
			throw new ExportError("too_large", "A picture in the document is larger than 20 MB.");
		}
		return Buffer.from(data[2], "base64");
	}
	if (/^data:/i.test(reference)) {
		throw new ExportError(
			"picture",
			"A picture in the document is not a PNG, JPEG, GIF or WebP image."
		);
	}
	if (/^(https?:)?\/\//i.test(reference) || /^(ftp|file):/i.test(reference)) {
		throw new ExportError(
			"picture",
			`The document links to a picture on the web (${reference.slice(0, 60)}). Exports never fetch ` +
				"pictures from the web: add the picture to the document (paste or upload it in the editor) instead."
		);
	}
	const found = resolve ? await resolve(reference) : undefined;
	if (!found) {
		throw new ExportError(
			"picture",
			`A picture of the document (${reference.slice(0, 60)}) is not stored with this conversation any more.`
		);
	}
	return found.bytes;
}

/**
 * Every picture of the Markdown, fetched, checked and brought to PNG, JPEG or GIF (WebP becomes PNG,
 * or JPEG when it is opaque and its PNG is over 2 MB), named `img-N.ext`. Throws `ExportError` for an
 * address on the web, a missing or damaged picture, an SVG, or too many or too large pictures.
 */
export async function preparePictures(
	markdown: string,
	resolve?: ResolvePicture
): Promise<{ markdown: string; pictures: PreparedPicture[] }> {
	const refs = pictureReferences(markdown);
	if (refs.length > MAX_PICTURES) {
		throw new ExportError(
			"too_large",
			`The document has ${refs.length} pictures; an export takes at most ${MAX_PICTURES}.`
		);
	}
	const names = new Map<string, string>();
	const pictures: PreparedPicture[] = [];
	let total = 0;
	for (const [i, ref] of refs.entries()) {
		const raw = await fetchPicture(ref, resolve);
		if (raw.byteLength > MAX_PICTURE_BYTES) {
			throw new ExportError("too_large", "A picture in the document is larger than 20 MB.");
		}
		const kind = sniff(raw);
		const label = `${i + 1}`;
		if (kind === "svg") {
			throw new ExportError("picture", `Picture ${label} is an SVG, which exports do not take.`);
		}
		if (kind === "other") {
			throw new ExportError("picture", `Picture ${label} is not a PNG, JPEG, GIF or WebP image.`);
		}
		const { bytes, mime } =
			kind === "webp"
				? await fromWebp(raw, label)
				: { bytes: Buffer.from(raw), mime: `image/${kind}` as const };
		total += bytes.byteLength;
		if (total > MAX_TOTAL_PICTURE_BYTES) {
			throw new ExportError(
				"too_large",
				"The pictures of the document are larger than 20 MB together."
			);
		}
		const name = `img-${i + 1}.${EXT[mime]}`;
		names.set(ref, name);
		pictures.push({ name, bytes, mime });
	}
	return { markdown: rewritePictures(markdown, (ref) => names.get(ref) ?? ref), pictures };
}

/** The Markdown with every picture inlined as a `data:` image (what the PDF converter needs). */
export function inlinePictures(markdown: string, pictures: PreparedPicture[]): string {
	const byName = new Map(pictures.map((p) => [p.name, p]));
	return rewritePictures(markdown, (ref) => {
		const p = byName.get(ref);
		return p ? `data:${p.mime};base64,${p.bytes.toString("base64")}` : ref;
	});
}

export interface NativeExport {
	bytes: Buffer;
	contentType: string;
	/** Which engine made it: Gotenberg's Chromium, or the document service. */
	engine: "gotenberg" | "documents";
	/** What the document service says it could not do exactly (formulas shown as source and the like). */
	notes: string[];
}

/** The file for `format`; throws `ExportError`, or `ConversionError` / `DocumentsError` with a message for a person. */
export async function exportNativeDocument(options: {
	markdown: string;
	title: string;
	format: "docx" | "pdf";
	fileStem?: string;
	resolvePicture?: ResolvePicture;
	signal?: AbortSignal;
	/** A stand-in for the diagram renderer (tests); by default the stack's boxed browser. */
	renderDiagrams?: DiagramRenderer;
}): Promise<NativeExport> {
	const { format, signal } = options;
	if (options.markdown.length > MAX_MARKDOWN_CHARS) {
		throw new ExportError(
			"too_large",
			`The document is longer than ${MAX_MARKDOWN_CHARS.toLocaleString("en")} characters.`
		);
	}
	const body = stripFrontMatter(options.markdown);
	const drawn = await embedDiagrams(body, {
		pictureCount: pictureReferences(body).length,
		render: options.renderDiagrams,
	});
	const { markdown, pictures } = await preparePictures(drawn.markdown, options.resolvePicture);
	if (format === "pdf" && isGotenbergEnabled()) {
		const html = markdownToHtml(inlinePictures(markdown, pictures));
		const bytes = await convertHtmlToPdf(html, {
			title: options.title,
			signal,
			maxBytes: MAX_PDF_HTML_BYTES,
			pageNumbers: true,
		});
		return { bytes, contentType: "application/pdf", engine: "gotenberg", notes: drawn.notes };
	}
	if (!isDocumentsConfigured()) {
		throw new ExportError("unavailable", "This deployment cannot make this file.");
	}
	const made = await createDocument(
		{
			format,
			spec: { markdown, title: options.title },
			file_name: `${options.fileStem ?? "document"}.${format}`,
		},
		pictures.map((p) => ({ name: p.name, bytes: p.bytes })),
		undefined,
		{ signal }
	);
	return {
		bytes: made.bytes,
		contentType: made.content_type,
		engine: "documents",
		notes: [...drawn.notes, ...made.notes],
	};
}

/** A message for a person for any failure of `exportNativeDocument`, and the HTTP status to answer with. */
export function exportFailure(err: unknown): { status: number; message: string } | undefined {
	if (err instanceof ExportError) {
		const status = err.kind === "unavailable" ? 501 : err.kind === "too_large" ? 413 : 422;
		return { status, message: err.message };
	}
	if (err instanceof ConversionError) {
		return { status: err.kind === "rejected" ? 422 : 502, message: err.message };
	}
	if (err instanceof DocumentsError) {
		return { status: err.kind === "rejected" ? 422 : 502, message: err.message };
	}
	return undefined;
}
