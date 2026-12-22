/**
 * Gotenberg, the document converter of the deploy kit's `office` profile:
 * LibreOffice turns Word, Excel, PowerPoint and OpenDocument files into PDF,
 * Chromium turns HTML into PDF. The chat uses it for two things — previews of
 * Office files (`previewStore.ts`) and the `convert_document` tool.
 *
 * `CHAT_GOTENBERG_URL` says where it is; empty means the feature is off, and
 * every caller treats that as "not offered", never as an error.
 *
 * Gotenberg parses untrusted documents, so the stack runs it on an internal
 * network with no way out, and this client adds what only a client can: a
 * deadline on every call, a cap on what comes back, a check that it really is
 * a PDF, and a limit on how many conversions this server has in flight (the
 * converter itself works through them one by one and refuses a long queue).
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Marked } from "marked";

import { logger } from "#lib/server/logger.ts";
import { highlightCode, katexBlockExtension, katexInlineExtension } from "#lib/utils/marked.ts";
import { OFFICE_EXTENSIONS, extensionOf, isOfficeDocument } from "#lib/utils/officeFormats.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/**
 * The version of what the converter produced, part of every preview's cache
 * key (`previewStore.ts`). Bump it whenever the way a document is converted
 * changes (Gotenberg's image, the LibreOffice options below): old previews
 * then stop matching and are made again on the next view.
 */
export const CONVERTER_VERSION = "gotenberg8.38-lo1";

/** One conversion gives up after this, whatever Gotenberg's own limit is. */
export const CONVERT_TIMEOUT_MS = 75_000;

/** The largest source file sent for conversion; larger ones are refused up front. */
export const MAX_SOURCE_BYTES = 30 * 1024 * 1024;

/** The largest PDF read back; Gotenberg's output is otherwise unbounded. */
export const MAX_PDF_BYTES = 64 * 1024 * 1024;

/** The largest HTML or Markdown document the tool renders. */
export const MAX_HTML_BYTES = 2 * 1024 * 1024;

/** What the page wrapper adds to a document (styles, and the formula fonts when there are formulas). */
const MAX_PAGE_OVERHEAD_BYTES = 1024 * 1024;

const PAGE_FOOTER =
	"<html><head><style>html,body{margin:0;padding:0}</style></head><body>" +
	'<div style="width:100%;text-align:center;font-size:9px;color:#666;font-family:Arial,sans-serif">' +
	'<span class="pageNumber"></span> / <span class="totalPages"></span></div></body></html>';

const MAX_CONCURRENT_CONVERSIONS = 3;

export { OFFICE_EXTENSIONS, extensionOf, isOfficeDocument };

const MIME_EXTENSION: Record<string, string> = {
	"application/msword": "doc",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
	"application/vnd.ms-excel": "xls",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
	"application/vnd.ms-powerpoint": "ppt",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
	"application/vnd.oasis.opendocument.text": "odt",
	"application/vnd.oasis.opendocument.spreadsheet": "ods",
	"application/vnd.oasis.opendocument.presentation": "odp",
	"application/rtf": "rtf",
	"text/rtf": "rtf",
};

/**
 * The file name to convert under, given what is stored: the stored type wins
 * (it was sniffed from the bytes when the file arrived), and the name's own
 * extension is the fallback. Undefined when neither says "Office document".
 */
export function officeFileName(
	mime: string | undefined,
	name: string | undefined
): string | undefined {
	const fromMime = mime ? MIME_EXTENSION[mime.split(";")[0].trim().toLowerCase()] : undefined;
	if (fromMime) return `document.${fromMime}`;
	if (name && isOfficeDocument(name)) return `document.${extensionOf(name)}`;
	return undefined;
}

/** The converter's base URL without a trailing slash, or "" when it is not configured. */
export function gotenbergUrl(): string {
	const raw = String(appConfig.CHAT_GOTENBERG_URL ?? "").trim();
	if (!raw) return "";
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return "";
		return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	} catch {
		return "";
	}
}

export function isGotenbergEnabled(): boolean {
	return gotenbergUrl() !== "";
}

export type ConversionFailure =
	"unsupported" | "too_large" | "unavailable" | "busy" | "timeout" | "rejected" | "failed";

/** A conversion that did not produce a PDF; `message` is safe to show a person or a model. */
export class ConversionError extends Error {
	constructor(
		readonly kind: ConversionFailure,
		message: string
	) {
		super(message);
		this.name = "ConversionError";
	}
}

let inFlight = 0;
const waiting: Array<() => void> = [];

async function withSlot<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	if (inFlight >= MAX_CONCURRENT_CONVERSIONS) {
		await new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				const at = waiting.indexOf(go);
				if (at >= 0) waiting.splice(at, 1);
				reject(new ConversionError("timeout", "The conversion was cancelled."));
			};
			const go = () => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			waiting.push(go);
		});
	}
	inFlight += 1;
	try {
		return await work();
	} finally {
		inFlight -= 1;
		waiting.shift()?.();
	}
}

async function post(route: string, form: FormData, signal?: AbortSignal): Promise<Buffer> {
	const base = gotenbergUrl();
	if (!base) throw new ConversionError("unavailable", "Document conversion is not configured.");
	const deadline = AbortSignal.timeout(CONVERT_TIMEOUT_MS);
	return withSlot(async () => {
		let response: Response;
		try {
			response = await fetch(`${base}${route}`, {
				method: "POST",
				body: form,
				signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
			});
		} catch (err) {
			if (deadline.aborted || (err instanceof Error && err.name === "TimeoutError")) {
				throw new ConversionError("timeout", "The conversion took too long and was stopped.");
			}
			if (signal?.aborted) throw new ConversionError("timeout", "The conversion was cancelled.");
			logger.warn({ err, route }, "gotenberg_unreachable");
			throw new ConversionError("unavailable", "The document converter is not reachable.");
		}
		if (!response.ok) {
			// Gotenberg's error bodies are short plain text; the log keeps them, the caller does not.
			const detail = (await response.text().catch(() => "")).slice(0, 300);
			logger.warn({ route, status: response.status, detail }, "gotenberg_conversion_refused");
			if (response.status === 503) {
				throw new ConversionError("busy", "The document converter is busy; try again shortly.");
			}
			if (response.status === 408 || response.status === 504) {
				throw new ConversionError("timeout", "The conversion took too long and was stopped.");
			}
			if (response.status >= 400 && response.status < 500) {
				throw new ConversionError(
					"rejected",
					"The converter could not read this file; it may be damaged or password-protected."
				);
			}
			throw new ConversionError("failed", "The converter failed on this file.");
		}
		const declared = Number(response.headers.get("content-length") ?? "0");
		if (declared > MAX_PDF_BYTES) {
			await response.body?.cancel().catch(() => undefined);
			throw new ConversionError("too_large", "The converted document is too large.");
		}
		const bytes = Buffer.from(await response.arrayBuffer());
		if (bytes.byteLength > MAX_PDF_BYTES) {
			throw new ConversionError("too_large", "The converted document is too large.");
		}
		if (bytes.byteLength < 5 || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") {
			logger.warn({ route, bytes: bytes.byteLength }, "gotenberg_answer_not_pdf");
			throw new ConversionError("failed", "The converter did not return a PDF.");
		}
		return bytes;
	}, signal);
}

/**
 * An Office file to PDF through LibreOffice. The file travels under a name
 * made here — `document.<ext>` — because Gotenberg picks the importer from
 * the extension and a person's file name is not something to hand it.
 */
export async function convertOfficeToPdf(
	bytes: Uint8Array,
	name: string,
	options: { signal?: AbortSignal } = {}
): Promise<Buffer> {
	const ext = extensionOf(name);
	if (!OFFICE_EXTENSIONS.has(ext)) {
		throw new ConversionError("unsupported", `A .${ext || "?"} file cannot be converted to PDF.`);
	}
	if (bytes.byteLength > MAX_SOURCE_BYTES) {
		throw new ConversionError(
			"too_large",
			`The file is larger than the ${MAX_SOURCE_BYTES / (1024 * 1024)} MB conversion limit.`
		);
	}
	const form = new FormData();
	form.append("files", new Blob([Uint8Array.from(bytes)]), `document.${ext}`);
	return post("/forms/libreoffice/convert", form, options.signal);
}

/**
 * The page the Chromium route renders. The browser has no way out (the
 * `office` network is internal, and Gotenberg refuses non-public addresses),
 * JavaScript is off in the container's flags, and this adds the third layer:
 * a policy that allows inline styles and data: images and fonts and nothing
 * else, and the tags that load or run something are dropped before it gets
 * there. A page with formulas also carries KaTeX's stylesheet with its fonts
 * inlined as `data:` (nothing is fetched), so it prints as the chat shows it.
 */
export function htmlPage(body: string, title = "Document"): string {
	const stripped = body
		.replace(/<(script|iframe|object|embed|frame|frameset|applet)\b[\s\S]*?<\/\1\s*>/gi, "")
		.replace(/<(script|iframe|object|embed|frame|frameset|applet|link|base|meta)\b[^>]*>/gi, "");
	const escapedTitle = title.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
	const math = stripped.includes('class="katex');
	return (
		`<!doctype html><html><head><meta charset="utf-8">` +
		`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">` +
		`<title>${escapedTitle}</title><style>${DOCUMENT_CSS}${PRINT_CSS}${math ? katexCss() : ""}</style></head><body>${stripped}</body></html>`
	);
}

const DOCUMENT_CSS =
	"body{font:11pt/1.5 'Liberation Sans',Arial,sans-serif;color:#111;max-width:46em;margin:0 auto}" +
	"h1,h2,h3{line-height:1.25}pre,code{font-family:'Liberation Mono',monospace;font-size:.92em}" +
	"pre{background:#f4f4f5;padding:.7em;border-radius:4px;white-space:pre-wrap}" +
	"table{border-collapse:collapse}td,th{border:1px solid #999;padding:.25em .5em}" +
	"img{max-width:100%}blockquote{border-left:3px solid #bbb;margin-left:0;padding-left:1em;color:#444}";

/**
 * What printing adds to the screen styles: headings stay with what follows,
 * a table row, a code block, a picture or a quote is not cut by a page break
 * where it fits on one page, a table's header repeats on the next page, task
 * lists drop their bullet, code is coloured, and a formula is never broken
 * across lines.
 */
const PRINT_CSS =
	"h1,h2,h3,h4,h5,h6{break-after:avoid;page-break-after:avoid}" +
	"pre,blockquote,figure,img,tr{break-inside:avoid;page-break-inside:avoid}" +
	"thead{display:table-header-group}tfoot{display:table-footer-group}" +
	"table{max-width:100%}th{background:#f4f4f5;text-align:left}" +
	"hr{border:0;border-top:1px solid #bbb;margin:1.2em 0}" +
	"img{height:auto;display:block;margin:.6em auto}" +
	"p:has(> img:only-child){text-align:center}" +
	"del{color:#555}" +
	"ul:has(> li > input[type=checkbox]){list-style:none;padding-left:.4em}" +
	"li > input[type=checkbox]{margin:0 .5em 0 0}" +
	".katex-display{break-inside:avoid;margin:.8em 0;overflow:visible}.katex{white-space:nowrap}" +
	".hljs-comment,.hljs-quote{color:#6a737d;font-style:italic}" +
	".hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-built_in{color:#a626a4}" +
	".hljs-string,.hljs-doctag,.hljs-regexp,.hljs-meta .hljs-string{color:#50a14f}" +
	".hljs-number,.hljs-attr,.hljs-attribute,.hljs-variable,.hljs-template-variable{color:#b76b01}" +
	".hljs-title,.hljs-section,.hljs-function .hljs-title,.hljs-name,.hljs-selector-id,.hljs-selector-class{color:#4078f2}" +
	".hljs-type,.hljs-class .hljs-title,.hljs-symbol,.hljs-bullet,.hljs-link{color:#c18401}" +
	".hljs-emphasis{font-style:italic}.hljs-strong{font-weight:700}";

let katexStyles: string | undefined;

/**
 * KaTeX's stylesheet with every font inlined as a `data:` URI (woff2 only:
 * Chromium reads it), read once from the installed package. The page's
 * policy lets the browser fetch nothing, so the fonts have to travel inside.
 */
function katexDist(): string {
	try {
		return path.dirname(createRequire(import.meta.url).resolve("katex/dist/katex.min.js"));
	} catch {
		// a bundled server file may sit where the package cannot be resolved from; the app runs from its root
		return path.join(process.cwd(), "node_modules", "katex", "dist");
	}
}

export function katexCss(): string {
	if (katexStyles !== undefined) return katexStyles;
	let css: string;
	try {
		const dist = katexDist();
		css = readFileSync(path.join(dist, "katex.min.css"), "utf8");
		css = css.replace(
			/src:url\(fonts\/([A-Za-z0-9_-]+)\.woff2\) format\("woff2"\)(?:,url\([^)]*\) format\("[a-z0-9]+"\))*/g,
			(_whole, name: string) => {
				const bytes = readFileSync(path.join(dist, "fonts", `${name}.woff2`));
				return `src:url(data:font/woff2;base64,${bytes.toString("base64")}) format("woff2")`;
			}
		);
	} catch (err) {
		logger.error({ err }, "katex_css_unreadable");
		throw new ConversionError("failed", "The formula fonts are missing from this installation.");
	}
	katexStyles = css;
	return css;
}

/** The only pictures a document may carry: inlined as `data:` (the converter fetches nothing). */
const IMAGE_DATA = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]*$/i;

/**
 * KaTeX and highlight.js run on the server's one thread, so a document is limited in how many formulas and
 * highlighted code blocks it can ask for; the rest are shown as plain source (still readable, and cheap).
 */
const MAX_FORMULAS = 1500;
const MAX_HIGHLIGHTED_BLOCKS = 100;

const escapeText = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function printMarked(): Marked {
	// `breaks`: a single newline is a line break, as in the chat's reading view and the editor.
	const marked = new Marked({ async: false, gfm: true, breaks: true });
	let formulas = 0;
	let highlighted = 0;
	const counted = <T extends typeof katexBlockExtension>(ext: T): T => ({
		...ext,
		renderer(token: { raw?: string }) {
			if (++formulas > MAX_FORMULAS) return escapeText(token.raw ?? "");
			return ext.renderer?.call(this, token as never);
		},
	});
	marked.use({
		extensions: [counted(katexBlockExtension), counted(katexInlineExtension)],
		renderer: {
			code(code: string, infostring: string | undefined): string {
				const lang = (infostring ?? "").trim().split(/\s+/)[0];
				if (
					lang.toLowerCase() === "latex" ||
					lang.toLowerCase() === "math" ||
					++highlighted > MAX_HIGHLIGHTED_BLOCKS
				) {
					return `<pre><code>${escapeText(code)}</code></pre>\n`;
				}
				const cls = lang ? ` language-${lang.replace(/[^A-Za-z0-9_-]/g, "")}` : "";
				return `<pre><code class="hljs${cls}">${highlightCode(code, lang || undefined)}</code></pre>\n`;
			},
			image(href: string, title: string | null, text: string): string {
				if (!IMAGE_DATA.test(href)) {
					throw new ConversionError(
						"rejected",
						`The document has a picture the converter cannot embed (${href.slice(0, 60)}). ` +
							"Pictures must be added to the document itself; a link to an address on the web is not fetched."
					);
				}
				const alt = escapeText(text);
				return `<img src="${href}" alt="${alt}"${title ? ` title="${title.replace(/"/g, "&quot;")}"` : ""}>`;
			},
		},
	});
	return marked;
}

/**
 * Markdown to the HTML body `htmlPage` wraps, as the chat renders it: tables, task lists, strikethrough,
 * highlighted code, KaTeX formulas (`$x$`, `$$x$$`) and pictures given as `data:` images. Raw HTML in it is
 * stripped there, not trusted. A picture that is not a `data:` image (an address on the web) is refused.
 */
export function markdownToHtml(markdown: string): string {
	return printMarked().parse(markdown) as string;
}

/**
 * HTML to PDF through Chromium. The document is one file (`index.html`), so
 * there is nothing for it to load: no assets are sent along, and anything it
 * names by URL fails, quietly, instead of failing the page.
 */
export async function convertHtmlToPdf(
	html: string,
	options: {
		title?: string;
		signal?: AbortSignal;
		/** Pictures travel inside the page, so a document with pictures needs a larger cap than the default. */
		maxBytes?: number;
		/** "n / N" at the foot of every page. */
		pageNumbers?: boolean;
	} = {}
): Promise<Buffer> {
	const cap = options.maxBytes ?? MAX_HTML_BYTES;
	if (Buffer.byteLength(html) > cap) {
		throw new ConversionError(
			"too_large",
			`The document is larger than the ${cap / (1024 * 1024)} MB limit.`
		);
	}
	const page = htmlPage(html, options.title);
	if (Buffer.byteLength(page) > cap + MAX_PAGE_OVERHEAD_BYTES) {
		throw new ConversionError(
			"too_large",
			`The document is larger than the ${cap / (1024 * 1024)} MB limit.`
		);
	}
	const form = new FormData();
	form.append("files", new Blob([page], { type: "text/html" }), "index.html");
	if (options.pageNumbers)
		form.append("files", new Blob([PAGE_FOOTER], { type: "text/html" }), "footer.html");
	form.append("skipNetworkIdleEvent", "true");
	form.append("failOnResourceLoadingFailed", "false");
	form.append("printBackground", "true");
	form.append("paperWidth", "8.27");
	form.append("paperHeight", "11.7");
	form.append("marginTop", "0.7");
	form.append("marginBottom", "0.7");
	form.append("marginLeft", "0.7");
	form.append("marginRight", "0.7");
	return post("/forms/chromium/convert/html", form, options.signal);
}

/**
 * A finished HTML document (its own styles, `@page` size and content policy; no scripts, which this
 * Chromium would not run anyway) to PDF, one page per `@page`: the slides of a deck at 1280x720.
 * Unlike `convertHtmlToPdf` the document is sent as it is, not wrapped in the prose page.
 */
export async function convertDeckHtmlToPdf(
	html: string,
	options: { signal?: AbortSignal } = {}
): Promise<Buffer> {
	if (Buffer.byteLength(html) > MAX_DECK_HTML_BYTES) {
		throw new ConversionError(
			"too_large",
			`The deck is larger than the ${MAX_DECK_HTML_BYTES / (1024 * 1024)} MB limit.`
		);
	}
	const form = new FormData();
	form.append("files", new Blob([html], { type: "text/html" }), "index.html");
	form.append("skipNetworkIdleEvent", "true");
	form.append("failOnResourceLoadingFailed", "false");
	form.append("printBackground", "true");
	form.append("preferCssPageSize", "true");
	form.append("paperWidth", "13.3333");
	form.append("paperHeight", "7.5");
	for (const side of ["Top", "Bottom", "Left", "Right"]) form.append(`margin${side}`, "0");
	return post("/forms/chromium/convert/html", form, options.signal);
}

/** A deck's document carries its pictures inline, so it is larger than a page of prose. */
export const MAX_DECK_HTML_BYTES = 24 * 1024 * 1024;

/** Test seam: the number of conversions this process has in flight. */
export function conversionsInFlight(): number {
	return inFlight;
}
