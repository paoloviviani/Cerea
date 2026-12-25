import katex from "katex";
import "katex/dist/contrib/mhchem.mjs";
import { Marked } from "marked";
import type { Tokens, TokenizerExtension, RendererExtension } from "marked";
import { parseDocument } from "htmlparser2";
// Simple type to replace removed WebSearchSource
type SimpleSource = {
	title?: string;
	link: string;
};
import hljs from "highlight.js/lib/core";
import type { LanguageFn } from "highlight.js";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import shell from "highlight.js/lib/languages/shell";
import python from "highlight.js/lib/languages/python";
import go from "highlight.js/lib/languages/go";
import rust from "highlight.js/lib/languages/rust";
import java from "highlight.js/lib/languages/java";
import csharp from "highlight.js/lib/languages/csharp";
import cpp from "highlight.js/lib/languages/cpp";
import cLang from "highlight.js/lib/languages/c";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import scss from "highlight.js/lib/languages/scss";
import markdownLang from "highlight.js/lib/languages/markdown";
import yaml from "highlight.js/lib/languages/yaml";
import sql from "highlight.js/lib/languages/sql";
import plaintext from "highlight.js/lib/languages/plaintext";
import { parseIncompleteMarkdown } from "./parseIncompleteMarkdown";
import { parseMarkdownIntoBlocks } from "./parseBlocks";
import { parseFileBlockInfo } from "./fileBlock";
import { linkKey } from "./linkKey";
import {
	escapeHTML,
	linkMarksKey,
	safeLinkTarget,
	type BlockToken,
	type LinkMarks,
	type Token,
} from "./markedLight";

// Re-export the light pieces so existing consumers of this module (the worker,
// tests) keep a single import site. Main-thread code must import them from
// ./markedLight directly — importing this module eagerly pulls KaTeX +
// highlight.js into the entry bundle.
export { escapeHTML, fallbackBlocks, safeLinkTarget } from "./markedLight";
export type { BlockToken, CodeToken, LinkMarks, TextToken, Token } from "./markedLight";

const bundledLanguages: [string, LanguageFn][] = [
	["javascript", javascript],
	["typescript", typescript],
	["json", json],
	["bash", bash],
	["shell", shell],
	["python", python],
	["go", go],
	["rust", rust],
	["java", java],
	["csharp", csharp],
	["cpp", cpp],
	["c", cLang],
	["xml", xml],
	["html", xml],
	["css", css],
	["scss", scss],
	["markdown", markdownLang],
	["yaml", yaml],
	["sql", sql],
	["plaintext", plaintext],
];

bundledLanguages.forEach(([name, language]) => hljs.registerLanguage(name, language));

// highlight.js and KaTeX run synchronously and can block their thread for a long time
// on large or pathological inputs (e.g. a model dumping a huge unlabeled code block or
// a giant math expression). SSR no longer runs this pipeline (see fallbackBlocks), but
// these caps still protect the markdown worker and the async processBlocks fallback.
// Output is unchanged for normal content and only degrades gracefully (escaped text)
// past these sizes.
const MAX_HIGHLIGHT_LENGTH = 50_000;
// Auto-detection tries every registered language, so it is far more expensive than
// single-language highlighting and gets a tighter cap.
const MAX_AUTO_HIGHLIGHT_LENGTH = 5_000;
const MAX_KATEX_LENGTH = 10_000;

// Media URL detection
const VIDEO_EXTENSIONS = /\.(mp4|webm|ogg|mov|m4v)([?#]|$)/i;
const AUDIO_EXTENSIONS = /\.(mp3|wav|m4a|aac|flac)([?#]|$)/i;

function isVideoUrl(url: string): boolean {
	return VIDEO_EXTENSIONS.test(url);
}

function isAudioUrl(url: string): boolean {
	return AUDIO_EXTENSIONS.test(url);
}

// Multimedia HTML sanitization (works in Web Workers - no DOM needed)
const MULTIMEDIA_TAGS = new Set(["video", "source", "audio"]);
const MULTIMEDIA_ALLOWED_ATTRS = new Set([
	"src",
	"type",
	"controls",
	"autoplay",
	"loop",
	"muted",
	"playsinline",
	"poster",
	"width",
	"height",
	"preload",
]);
const MULTIMEDIA_BOOLEAN_ATTRS = new Set(["controls", "autoplay", "loop", "muted", "playsinline"]);
const MULTIMEDIA_URI_ATTRS = new Set(["src", "poster"]);
const MULTIMEDIA_ALLOWED_URI_PATTERN = /^(?!javascript:|data:text\/html)/i;
const MULTIMEDIA_HTML_REGEX = /<\/?(video|source|audio)\b/i;

type HtmlNode = {
	type: string;
	name?: string;
	attribs?: Record<string, string>;
	children?: HtmlNode[];
	data?: string;
};

interface katexBlockToken extends Tokens.Generic {
	type: "katexBlock";
	raw: string;
	text: string;
	displayMode: true;
}

interface katexInlineToken extends Tokens.Generic {
	type: "katexInline";
	raw: string;
	text: string;
	displayMode: boolean;
}

function renderKatex(token: katexBlockToken | katexInlineToken): string {
	if (token.text.length > MAX_KATEX_LENGTH) {
		return escapeHTML(token.raw);
	}
	return katex.renderToString(token.text, {
		throwOnError: false,
		displayMode: token.displayMode,
	});
}

/**
 * Is the character at `index` inside a same-line, still-open inline code
 * span (an odd number of backticks since the last line break)? Marked's
 * block and inline extensions only get a `start()` hint, not code-span
 * awareness, so without this a `$$`/`\(` sitting inside `` `...` `` makes
 * marked cut the surrounding paragraph or text run right before it —
 * stranding the code span's own backticks as stray text on either side of
 * a bogus math match (confirmed: "` in your template." coming out as
 * literal text around a rendered formula for `` `$$x$$` ``).
 */
function isInsideCodeSpan(text: string, index: number): boolean {
	const lineStart = text.lastIndexOf("\n", index - 1) + 1;
	const backticks = text.slice(lineStart, index).match(/`/g)?.length ?? 0;
	return backticks % 2 === 1;
}

/** The first `$$`/`\[` in `src` that isn't inside a code span, or -1. Shared
 * by the block and inline extensions' `start()` — both need the same
 * code-span exclusion, over their own delimiter patterns. */
function firstMathStart(src: string, pattern: RegExp): number {
	const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
	const withG = new RegExp(pattern.source, flags);
	let match: RegExpExecArray | null;
	while ((match = withG.exec(src))) {
		if (!isInsideCodeSpan(src, match.index)) return match.index;
	}
	return -1;
}

export const katexBlockExtension: TokenizerExtension & RendererExtension = {
	name: "katexBlock",
	level: "block",

	start(src: string): number | undefined {
		return firstMathStart(src, /\${2}|\\\[/);
	},

	tokenizer(src: string): katexBlockToken | undefined {
		// 1) $$ ... $$
		const rule1 = /^\${2}([\s\S]+?)\${2}/;
		const match1 = rule1.exec(src);
		if (match1) {
			const token: katexBlockToken = {
				type: "katexBlock",
				raw: match1[0],
				text: match1[1].trim(),
				displayMode: true,
			};
			return token;
		}

		// 2) \[ ... \]
		const rule2 = /^\\\[([\s\S]+?)\\\]/;
		const match2 = rule2.exec(src);
		if (match2) {
			const token: katexBlockToken = {
				type: "katexBlock",
				raw: match2[0],
				text: match2[1].trim(),
				displayMode: true,
			};
			return token;
		}

		return undefined;
	},

	renderer(token) {
		if (token.type === "katexBlock") {
			return renderKatex(token as katexBlockToken);
		}
		return undefined;
	},
};

export const katexInlineExtension: TokenizerExtension & RendererExtension = {
	name: "katexInline",
	level: "inline",

	start(src: string): number | undefined {
		return firstMathStart(src, /\$|\\\(/);
	},

	tokenizer(src: string): katexInlineToken | undefined {
		// 1) $$...$$ mid-inline: the block extension only ever sees this when
		// it starts a block (or a paragraph is cut right before it, §
		// katexBlockExtension.start); text that a container tokenizes
		// directly as inline (a heading, a list item, a table cell) hands
		// `$$...$$` to this tokenizer whole. Tried before the single-$ rule
		// below, or its
		// first `$` would be left stranded as text and its second `$` would
		// pair with the *closing* pair's first `$` — the reported bug, a
		// stray `$` on each side around an inline (not display) render.
		// Rendered in display mode, the same convention as the block form.
		const ruleDouble = /^\${2}([\s\S]+?)\${2}/;
		const matchDouble = ruleDouble.exec(src);
		if (matchDouble) {
			const token: katexInlineToken = {
				type: "katexInline",
				raw: matchDouble[0],
				text: matchDouble[1].trim(),
				displayMode: true,
			};
			return token;
		}

		// 2) $...$. Two currency mentions on one line ("$5 and $10") must not
		// pair up across the words between them into one bogus formula, so:
		// either tight on both sides ($x$, the usual form), or padded on
		// both sides ($ x $, which some models write). Mixed padding ($ x$,
		// $x $) stays text. And the closing `$` is never followed by a digit
		// (pandoc's rule), a second guard against currency.
		const rule1 = /^\$(?:(?!\s)([^$]+?)(?<!\s)|\s([^$]+?)\s)\$(?!\d)/;
		const match1 = rule1.exec(src);
		if (match1) {
			const token: katexInlineToken = {
				type: "katexInline",
				raw: match1[0],
				text: (match1[1] ?? match1[2]).trim(),
				displayMode: false,
			};
			return token;
		}

		// 3) \(...\)
		const rule2 = /^\\\(([\s\S]+?)\\\)/;
		const match2 = rule2.exec(src);
		if (match2) {
			const token: katexInlineToken = {
				type: "katexInline",
				raw: match2[0],
				text: match2[1].trim(),
				displayMode: false,
			};
			return token;
		}

		return undefined;
	},

	renderer(token) {
		if (token.type === "katexInline") {
			return renderKatex(token as katexInlineToken);
		}
		return undefined;
	},
};

function addInlineCitations(md: string, webSearchSources: SimpleSource[] = []): string {
	const linkStyle =
		"color: rgb(59, 130, 246); text-decoration: none; hover:text-decoration: underline;";
	return md.replace(/\[(\d+)\]/g, (match: string) => {
		const indices: number[] = (match.match(/\d+/g) || []).map(Number);
		const links: string = indices
			.map((index: number) => {
				if (index === 0) return false;
				const source = webSearchSources[index - 1];
				const sourceHref = safeLinkTarget(source?.link);
				if (sourceHref) {
					return `<a href="${escapeHTML(sourceHref)}" target="_blank" rel="noreferrer" style="${linkStyle}">${index}</a>`;
				}
				return "";
			})
			.filter(Boolean)
			.join(", ");
		return links ? ` <sup>${links}</sup>` : match;
	});
}

export function highlightCode(text: string, lang?: string): string {
	// Very large blocks would block the event loop for too long; render them as
	// escaped plain text instead.
	if (text.length > MAX_HIGHLIGHT_LENGTH) {
		return escapeHTML(text);
	}
	if (lang && hljs.getLanguage(lang)) {
		try {
			return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
		} catch {
			// fall through to auto-detect
		}
	}
	// Auto-detection runs every grammar over the input and is the most expensive path;
	// skip it for larger blocks rather than stalling the event loop.
	if (text.length > MAX_AUTO_HIGHLIGHT_LENGTH) {
		return escapeHTML(text);
	}
	return hljs.highlightAuto(text).value;
}

function sanitizeMediaUrl(value: string): string | undefined {
	const trimmed = value.trim().replace(/>$/, "");
	if (!MULTIMEDIA_ALLOWED_URI_PATTERN.test(trimmed)) return undefined;
	return trimmed;
}

function serializeMediaAttributes(attribs?: Record<string, string>): string {
	if (!attribs) return "";
	const parts: string[] = [];
	for (const [rawName, rawValue] of Object.entries(attribs)) {
		const name = rawName.toLowerCase();
		if (!MULTIMEDIA_ALLOWED_ATTRS.has(name)) continue;
		if (MULTIMEDIA_BOOLEAN_ATTRS.has(name)) {
			parts.push(name);
			continue;
		}
		let value = rawValue ?? "";
		if (MULTIMEDIA_URI_ATTRS.has(name)) {
			const safeUrl = sanitizeMediaUrl(value);
			if (!safeUrl) continue;
			value = safeUrl;
		}
		parts.push(`${name}="${escapeHTML(value)}"`);
	}
	return parts.length ? ` ${parts.join(" ")}` : "";
}

function serializeMediaNode(node: HtmlNode, state: { hasDisallowedTag: boolean }): string {
	if (node.type === "text") {
		return escapeHTML(node.data ?? "");
	}
	if (node.type === "tag" || node.type === "script" || node.type === "style") {
		const tagName = node.name?.toLowerCase() ?? "";
		if (!MULTIMEDIA_TAGS.has(tagName)) {
			state.hasDisallowedTag = true;
			return "";
		}
		const attrs = serializeMediaAttributes(node.attribs);
		if (tagName === "source") {
			return `<source${attrs}>`;
		}
		const children = (node.children ?? [])
			.map((child) => serializeMediaNode(child, state))
			.join("");
		return `<${tagName}${attrs}>${children}</${tagName}>`;
	}
	if (node.type === "comment") {
		return "";
	}
	return "";
}

/**
 * Sanitizes HTML to allow only video/audio/source tags with safe attributes.
 * Uses htmlparser2 which works in Web Workers (no DOM needed).
 * If any disallowed tags are found, escapes the entire input.
 */
function sanitizeHtmlForMultimedia(html: string): string {
	if (!MULTIMEDIA_HTML_REGEX.test(html)) {
		return escapeHTML(html);
	}
	// domhandler's node types are a class hierarchy; HtmlNode is the slice the serializer reads.
	const document = parseDocument(html, {
		lowerCaseAttributeNames: true,
		lowerCaseTags: true,
		recognizeSelfClosing: true,
	}) as unknown as { children: HtmlNode[] };
	const state = { hasDisallowedTag: false };
	const sanitized = (document.children ?? [])
		.map((child) => serializeMediaNode(child, state))
		.join("");
	if (state.hasDisallowedTag) {
		return escapeHTML(html);
	}
	return sanitized;
}

/**
 * Some models write citations as `【https://example.com/page】` or `【4†source】`
 * (CJK lenticular brackets). Raw, they read as noise. Each one becomes a small
 * source chip: a link showing the site's name when the marker holds a URL, the
 * numbered source when it names one of `sources`, and nothing otherwise (a
 * marker that points nowhere is not worth showing).
 */
const CITE_OPEN = "\uE000";
const CITE_CLOSE = "\uE001";
const CHIP_STYLE =
	"display:inline-block;margin:0 .15em;padding:0 .5em;border-radius:9999px;background:rgba(127,127,127,.16);color:inherit;font-size:.75em;line-height:1.6;text-decoration:none;vertical-align:baseline;white-space:nowrap;max-width:14em;overflow:hidden;text-overflow:ellipsis;";

/**
 * The mark after a link nothing in the chat accounts for (Lucide `circle-question-mark`). The icon is
 * laid over padding, not put in the line: a line may break beside an inline picture, whatever the
 * characters around it, and must not break between a link and its mark. None of it is copied.
 */
function linkMark(label: string): string {
	const text = escapeHTML(label);
	return (
		`<span data-link-mark data-exclude-from-copy role="img" aria-label="${text}" title="${text}" ` +
		`style="position:relative;padding-left:1em;color:var(--colour-warn);user-select:none">` +
		`<svg aria-hidden="true" viewBox="0 0 24 24" width="0.85em" height="0.85em" fill="none" ` +
		`stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ` +
		`style="position:absolute;left:0.15em;top:50%;transform:translateY(-50%)">` +
		`<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/>` +
		`<path d="M12 17h.01"/></svg></span>`
	);
}

/** The mark for `href`, or nothing. */
type Marker = (href: string) => string;

function markerFor(marks: LinkMarks | undefined): Marker {
	if (!marks?.keys.length) return () => "";
	const keys = new Set(marks.keys);
	const mark = linkMark(marks.label);
	return (href) => {
		const key = linkKey(href);
		return key && keys.has(key) ? mark : "";
	};
}

function chipFor(inner: string, sources: SimpleSource[], marker: Marker): string {
	const url = /https?:\/\/[^\s】]+/i.exec(inner)?.[0];
	let href: string | undefined;
	let label = "";
	if (url) {
		href = safeLinkTarget(url);
		try {
			label = new URL(url).hostname.replace(/^www\./, "");
		} catch {
			label = "";
		}
	} else {
		const n = Number(/^\s*(\d+)/.exec(inner)?.[1]);
		const source = Number.isInteger(n) && n > 0 ? sources[n - 1] : undefined;
		if (source) {
			href = safeLinkTarget(source.link);
			try {
				label = new URL(source.link).hostname.replace(/^www\./, "");
			} catch {
				label = String(n);
			}
		}
	}
	if (!href || !label) return "";
	return `<a href="${escapeHTML(href)}" target="_blank" rel="noreferrer" data-citation-chip style="${CHIP_STYLE}">${escapeHTML(label)}</a>${marker(href)}`;
}

/** Swap `【…】` for markers the markdown parser leaves alone, outside code fences. */
function protectCitations(md: string, found: string[]): string {
	return md
		.split(/(```[\s\S]*?(?:```|$))/)
		.map((part, i) =>
			i % 2 === 1
				? part
				: part.replace(/【([^】\n]*)】/g, (_m, inner: string) => {
						found.push(inner);
						return `${CITE_OPEN}${found.length - 1}${CITE_CLOSE}`;
					})
		)
		.join("");
}

function createMarkedInstance(sources: SimpleSource[], marks?: LinkMarks): Marked {
	const marker = markerFor(marks);
	const citations: string[] = [];
	return new Marked({
		hooks: {
			preprocess: (md) => protectCitations(md, citations),
			postprocess: (html) =>
				addInlineCitations(html, sources).replace(
					new RegExp(`${CITE_OPEN}(\\d+)${CITE_CLOSE}`, "g"),
					(_m, i: string) => chipFor(citations[Number(i)] ?? "", sources, marker)
				),
		},
		extensions: [katexBlockExtension, katexInlineExtension],
		renderer: {
			link: (href, title, text) => {
				// Placeholder emitted by parseIncompleteMarkdown while a link's URL is
				// still streaming in: render an inert anchor instead of a dead link.
				if (href === "streamdown:incomplete-link") {
					return `<a data-incomplete-link>${text}</a>`;
				}
				const safeHref = safeLinkTarget(href);
				// `text` is already-rendered inline HTML: keep it as is, never re-escape.
				return safeHref
					? `<a href="${escapeHTML(safeHref)}" target="_blank" rel="noreferrer">${text}</a>${marker(safeHref)}`
					: `<span>${text}</span>`;
			},
			image: (href, title, text) => {
				const safeHref = safeLinkTarget(href, "image");
				if (!safeHref) return `<span>${escapeHTML(text ?? "")}</span>`;

				const safeSrc = escapeHTML(safeHref);
				const safeTitle = title ? ` title="${escapeHTML(title)}"` : "";
				const safeAlt = escapeHTML(text ?? "");

				if (isVideoUrl(safeHref)) {
					return `<video controls${safeTitle}><source src="${safeSrc}">${safeAlt}</video>`;
				}
				if (isAudioUrl(safeHref)) {
					return `<audio controls${safeTitle}><source src="${safeSrc}">${safeAlt}</audio>`;
				}
				return `<img src="${safeSrc}" alt="${safeAlt}"${safeTitle} />`;
			},
			html: (html) => sanitizeHtmlForMultimedia(html),
		},
		gfm: true,
		breaks: true,
	});
}
function isFencedBlockClosed(raw?: string): boolean {
	if (!raw) return true;
	/* eslint-disable-next-line no-control-regex */
	const trimmed = raw.replace(/[\s\u0000]+$/, "");
	const openingFenceMatch = trimmed.match(/^([`~]{3,})/);
	if (!openingFenceMatch) {
		return true;
	}
	const fence = openingFenceMatch[1];
	const closingFencePattern = new RegExp(`(?:\n|\r\n)${fence}(?:[\t ]+)?$`);
	return closingFencePattern.test(trimmed);
}

const blockCache = new Map<string, BlockToken>();

// The markdown worker pool keeps a small number of long-lived workers alive for the whole
// session, so their blockCache no longer dies with a per-message worker. Bound it (Map
// preserves insertion order, so deleting the first key evicts the oldest entry) to keep
// memory flat across very long / many conversations. Comfortably larger than any single
// conversation, so normal usage still gets full cache hits.
const BLOCK_CACHE_MAX = 2000;

function rememberBlock(key: string, block: BlockToken) {
	blockCache.set(key, block);
	if (blockCache.size > BLOCK_CACHE_MAX) {
		const oldest = blockCache.keys().next().value;
		if (oldest !== undefined) blockCache.delete(oldest);
	}
}

function cacheKey(index: number, blockContent: string, sources: SimpleSource[], marks?: LinkMarks) {
	const sourceKey = sources.map((s) => s.link).join("|");
	return `${index}-${hashString(blockContent)}|${sourceKey}|${linkMarksKey(marks)}`;
}

export async function processTokens(
	content: string,
	sources: SimpleSource[],
	marks?: LinkMarks
): Promise<Token[]> {
	const marked = createMarkedInstance(sources, marks);
	const tokens = marked.lexer(content);

	const processedTokens = await Promise.all(
		tokens.map(async (token) => {
			if (token.type === "code") {
				return {
					type: "code" as const,
					lang: token.lang,
					// A file-block annotation (```markdown title=report.md) is not a
					// highlightable language: highlight with the token before it, so
					// streaming titled blocks don't fall into expensive auto-detection.
					code: highlightCode(token.text, parseFileBlockInfo(token.lang)?.language ?? token.lang),
					rawCode: token.text,
					isClosed: isFencedBlockClosed(token.raw ?? ""),
				};
			} else {
				return {
					type: "text" as const,
					html: marked.parse(token.raw),
				};
			}
		})
	);

	return processedTokens;
}

export function processTokensSync(
	content: string,
	sources: SimpleSource[],
	marks?: LinkMarks
): Token[] {
	const marked = createMarkedInstance(sources, marks);
	const tokens = marked.lexer(content);
	return tokens.map((token) => {
		if (token.type === "code") {
			return {
				type: "code" as const,
				lang: token.lang,
				code: highlightCode(token.text, parseFileBlockInfo(token.lang)?.language ?? token.lang),
				rawCode: token.text,
				isClosed: isFencedBlockClosed(token.raw ?? ""),
			};
		}
		return { type: "text" as const, html: marked.parse(token.raw) };
	});
}

/**
 * Simple hash function for generating stable block IDs
 */
function hashString(str: string): string {
	let hash = 0;
	for (let i = 0; i < str.length; i++) {
		const char = str.charCodeAt(i);
		hash = (hash << 5) - hash + char;
		hash = hash & hash; // Convert to 32bit integer
	}
	return Math.abs(hash).toString(36);
}

/**
 * Process markdown content into blocks with stable IDs for efficient memoization.
 * Each block is processed independently and assigned a content-based hash ID.
 *
 * `streaming` applies incomplete-markdown repairs (remend) to the content before
 * splitting, like upstream streamdown does in streaming mode. It must be false for
 * completed messages so valid final markdown (e.g. a trailing setext heading) is
 * not rewritten by the streaming flash guards.
 */
export async function processBlocks(
	content: string,
	sources: SimpleSource[] = [],
	streaming = false,
	marks?: LinkMarks
): Promise<BlockToken[]> {
	const processedContent = streaming ? parseIncompleteMarkdown(content) : content;
	const blocks = parseMarkdownIntoBlocks(processedContent);

	return await Promise.all(
		blocks.map(async (blockContent, index) => {
			const key = cacheKey(index, blockContent, sources, marks);
			const cached = blockCache.get(key);
			if (cached) return cached;

			const tokens = await processTokens(blockContent, sources, marks);
			const block: BlockToken = {
				id: `${index}-${hashString(blockContent)}`,
				content: blockContent,
				tokens,
			};
			rememberBlock(key, block);
			return block;
		})
	);
}

/**
 * Synchronous version of processBlocks. Kept for non-SSR callers and tests; it is no
 * longer used on the SSR render path (see fallbackBlocks).
 */
export function processBlocksSync(
	content: string,
	sources: SimpleSource[] = [],
	streaming = false,
	marks?: LinkMarks
): BlockToken[] {
	const processedContent = streaming ? parseIncompleteMarkdown(content) : content;
	const blocks = parseMarkdownIntoBlocks(processedContent);

	return blocks.map((blockContent, index) => {
		const key = cacheKey(index, blockContent, sources, marks);
		const cached = blockCache.get(key);
		if (cached) return cached;

		const tokens = processTokensSync(blockContent, sources, marks);
		const block: BlockToken = {
			id: `${index}-${hashString(blockContent)}`,
			content: blockContent,
			tokens,
		};
		rememberBlock(key, block);
		return block;
	});
}
