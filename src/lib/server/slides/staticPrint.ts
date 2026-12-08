/**
 * A deck as a print document that needs no JavaScript (ADR 0111, ADR 0136): one 1280x720 page per
 * slide, laid out with plain CSS. Gotenberg's Chromium runs with JavaScript off (the kit's
 * `--chromium-disable-javascript`), so reveal.js cannot lay the pages out there; this document is the
 * same slides in the same stylesheets (`deckSheets`: reset, reveal's structure, the neutral base, the
 * theme, the deck's own CSS and the brand), placed by CSS alone. Where the `fetch` profile's browser
 * is the only renderer, the live reveal print layout (`document.ts`) is still what it draws.
 *
 * Differences from reveal's own print layout, by design: fragments are all shown, vertical stacks
 * become consecutive pages, a Markdown deck's slides are centred with flexbox (reveal measures and
 * offsets them), and `data-background-*` becomes the page's background (colour, gradient, data: image).
 */
import { marked } from "marked";
import { parseHTML } from "linkedom";
import { highlightCode } from "$lib/utils/marked";
import { deckTitle, highlightFences, parseDeck, type ParsedDeck } from "$lib/utils/slides/deck";
import { mightHaveMath } from "$lib/utils/slides/math";
import { deckSheets } from "$lib/utils/slides/srcdoc";
import { sanitizeLogo } from "$lib/utils/slides/themes";
import { slideDefaults } from "$lib/server/slideDefaults";
import { splitSlides } from "./pptxSpec";

/** The same content policy as the other deck documents: no network, no script, inline styles. */
const CSP =
	"default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; script-src 'none'";

const SAFE_COLOR = /^[#\w(),.%\s/-]{1,200}$/;
const SAFE_GRADIENT = /^(linear|radial|conic)-gradient\([#\w(),.%\s/-]{1,300}\)$/i;
const SAFE_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/;

function attr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

interface Page {
	/** The section's own attributes (class, style, id) and its inner HTML */
	classes: string;
	style: string;
	html: string;
	notes: string;
	background: string;
}

/** `data-background-*` of a section as a CSS declaration for the page; only validated values pass. */
function backgroundOf(get: (name: string) => string | null): string {
	const color = get("data-background-color") ?? get("data-background");
	const gradient = get("data-background-gradient");
	const image = get("data-background-image");
	const parts: string[] = [];
	if (image && SAFE_IMAGE.test(image.trim())) {
		const size = (get("data-background-size") ?? "cover").replace(/[^a-z0-9% -]/gi, "") || "cover";
		parts.push(
			`background-image:url("${image.trim()}");background-size:${size};background-position:center;background-repeat:no-repeat`
		);
	}
	if (gradient && SAFE_GRADIENT.test(gradient.trim())) parts.push(`background:${gradient.trim()}`);
	else if (color && SAFE_COLOR.test(color.trim())) parts.push(`background-color:${color.trim()}`);
	return parts.join(";");
}

/** Every slide you can land on, in order: top-level sections, and the sections inside a stack one by one. */
function htmlPages(body: string): { pages: Page[]; styles: string } {
	const { document } = parseHTML(
		`<!doctype html><html><body><div id="deck">${body}</div></body></html>`
	);
	const root = document.getElementById("deck");
	const pages: Page[] = [];
	if (!root) return { pages, styles: "" };
	const leaf = (section: Element) => {
		const notes = section.querySelector("aside.notes");
		const text = notes?.textContent?.trim() ?? "";
		notes?.remove();
		pages.push({
			classes: section.getAttribute("class") ?? "",
			style: section.getAttribute("style") ?? "",
			html: section.innerHTML,
			notes: text,
			background: backgroundOf((n) => section.getAttribute(n)),
		});
	};
	// The deck's own <style> blocks sit beside its sections; they carry the design
	const styles = Array.from(root.children)
		.filter((c) => c.tagName.toLowerCase() === "style")
		.map((c) => `<style>${c.textContent ?? ""}</style>`)
		.join("\n");
	for (const top of Array.from(root.children)) {
		if (top.tagName.toLowerCase() !== "section") continue;
		const inner = Array.from(top.children).filter((c) => c.tagName.toLowerCase() === "section");
		if (inner.length > 0) for (const s of inner) leaf(s);
		else leaf(top);
	}
	return { pages, styles };
}

const SLIDE_COMMENT = /<!--\s*\.slide:([\s\S]*?)-->/i;

function markdownPages(body: string): Page[] {
	return splitSlides(body).map((source) => {
		const noteAt = source.search(/^Note:/im);
		let text = noteAt >= 0 ? source.slice(0, noteAt) : source;
		const notes =
			noteAt >= 0
				? source
						.slice(noteAt)
						.replace(/^Note:[ \t]*/i, "")
						.trim()
				: "";
		const comment = SLIDE_COMMENT.exec(text)?.[1] ?? "";
		text = text.replace(/<!--[\s\S]*?-->/g, "");
		const get = (name: string) =>
			new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(comment)?.[1] ?? null;
		const html = marked.parse(highlightFences(text, highlightCode), {
			async: false,
			gfm: true,
		}) as string;
		return {
			classes: get("class") ?? "",
			style: "",
			html,
			notes,
			background: backgroundOf(get),
		};
	});
}

const PRINT_CSS = `
@page{size:1280px 720px;margin:0}
html,body{width:1280px;height:auto!important;margin:0;overflow:visible!important;background:#fff}
body{-webkit-print-color-adjust:exact;print-color-adjust:exact}
.reveal{width:1280px!important;height:auto!important;position:static!important;overflow:visible!important}
.reveal .slides{position:static!important;display:block!important;width:1280px!important;height:auto!important;margin:0!important;padding:0!important;transform:none!important;zoom:1!important}
.cerea-page{position:relative;width:1280px;height:720px;overflow:hidden;box-sizing:border-box;break-after:page;page-break-after:always;break-inside:avoid;background:var(--r-background-color,#fff)}
.cerea-page:last-child{break-after:auto;page-break-after:auto}
.reveal .slides .cerea-page>section{display:block;position:absolute;left:0;top:0;width:1280px;height:720px;box-sizing:border-box;margin:0;transform:none;visibility:visible;opacity:1;pointer-events:none}
.reveal.cerea-md .slides .cerea-page>section{display:flex;flex-direction:column;justify-content:center;padding:0 52px}
.reveal.cerea-md .slides .cerea-page>section>table{align-self:flex-start}
.reveal .fragment{opacity:1!important;visibility:visible!important}
.cerea-notes-page{position:relative;width:1280px;height:720px;box-sizing:border-box;padding:56px 72px;overflow:hidden;break-after:page;page-break-after:always;background:#fff;color:#111827;font:28px/1.4 system-ui,sans-serif;white-space:pre-wrap}
.cerea-notes-page h3{font:600 20px/1.2 system-ui,sans-serif;color:#6b7280;margin:0 0 16px}
`;

export interface StaticPrintInput {
	content: string;
	/** A data: URL for the deck's own logo, already read by the app */
	logo?: string;
	/** Notes on a page of their own after each slide */
	notes?: boolean;
	notesLabel?: string;
}

/** The deck as a JavaScript-free print document, and its title. */
export async function buildStaticPrintDocument(
	input: StaticPrintInput
): Promise<{ html: string; title: string; slides: number }> {
	const parsed: ParsedDeck = parseDeck(input.content);
	const logo = sanitizeLogo(input.logo);
	const math = mightHaveMath(input.content)
		? (await import("$lib/utils/slides/mathSupport")).math
		: undefined;
	const sheets = deckSheets(parsed, {
		org: slideDefaults(),
		logoDataUrl: logo?.startsWith("data:") ? logo : undefined,
		highlight: highlightCode,
		math,
	});
	const { pages, styles: deckStyles } = sheets.markdown
		? { pages: markdownPages(sheets.deckBody), styles: "" }
		: htmlPages(sheets.deckBody);
	const body = pages
		.map((p) => {
			const page = `<div class="cerea-page"${p.background ? ` style="${attr(p.background)}"` : ""}><section class="${attr(
				`present ${p.classes}`.trim()
			)}"${p.style ? ` style="${attr(p.style)}"` : ""}>${p.html}</section></div>`;
			const notes =
				input.notes && p.notes
					? `<div class="cerea-notes-page"><h3>${escapeHtml(input.notesLabel ?? "Speaker notes")}</h3>${escapeHtml(p.notes)}</div>`
					: "";
			return page + notes;
		})
		.join("\n");
	// `print-pdf` on <html> switches off reveal's own print rules for a page it did not lay out
	const html = `<!doctype html>
<html lang="en" class="print-pdf"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>${sheets.title}</title>
${sheets.styles}
${deckStyles}
<style>${PRINT_CSS}</style>
</head>
<body>
<div class="reveal${sheets.markdown ? " cerea-md" : ""}"><div class="slides">
${body}
</div></div>
</body></html>`;
	return { html, title: deckTitle(parsed), slides: pages.length };
}
