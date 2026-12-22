/**
 * What a copied file is, decided by Cerea (ADR 0152). The sender's `filetype` metadata and a
 * machine's own idea of the type are ignored: the type comes from an allowlist keyed by the path's
 * extension, and for the binary kinds it must agree with the file's first bytes. Anything else is
 * `application/octet-stream`.
 *
 * The result is a label for lists and downloads. It is not a licence to render: a version of any
 * type, `text/html` and `image/svg+xml` included, is shown only inside a sandbox the viewer sets
 * up itself.
 */

const BY_EXTENSION: Record<string, string> = {
	txt: "text/plain",
	log: "text/plain",
	md: "text/markdown",
	csv: "text/csv",
	tsv: "text/tab-separated-values",
	json: "application/json",
	html: "text/html",
	htm: "text/html",
	css: "text/css",
	js: "text/javascript",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	pdf: "application/pdf",
};

const MAGIC: Record<string, (head: Uint8Array) => boolean> = {
	"image/png": (h) => startsWith(h, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	"image/jpeg": (h) => startsWith(h, [0xff, 0xd8, 0xff]),
	"image/gif": (h) => startsWith(h, ascii("GIF8")),
	"image/webp": (h) => startsWith(h, ascii("RIFF")) && startsWith(h.subarray(8), ascii("WEBP")),
	"application/pdf": (h) => startsWith(h, ascii("%PDF-")),
};

function ascii(s: string): number[] {
	return [...s].map((c) => c.charCodeAt(0));
}

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
	return bytes.length >= prefix.length && prefix.every((b, i) => bytes[i] === b);
}

export const FALLBACK_MIME = "application/octet-stream";

/** The first bytes `deriveMime` needs to check a binary kind. */
export const MIME_SNIFF_BYTES = 16;

/** The type of a file at `path` whose first bytes are `head`. */
export function deriveMime(path: string, head: Uint8Array): string {
	const name = path.split("/").at(-1) ?? "";
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return FALLBACK_MIME;
	const mime = BY_EXTENSION[name.slice(dot + 1).toLowerCase()];
	if (!mime) return FALLBACK_MIME;
	const check = MAGIC[mime];
	return check && !check(head) ? FALLBACK_MIME : mime;
}
