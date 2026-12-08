/**
 * A Markdown deck (ADR 0111) as the `doc_create` pptx spec (ADR 0136, C273): the export that turns
 * a deck shown in the chat into an editable PowerPoint file. Deterministic, no model: each
 * `---` slide becomes one slide in a real layout, so the file keeps the master's look and the
 * user edits it in PowerPoint.
 *
 * What carries over: the slide's first heading (title), a title slide's subtitle, paragraphs
 * with bold, italic, code and links, bullet and numbered lists (nested), one table, images that
 * are `data:` URLs (PNG, JPEG, GIF), code blocks, quotes, the speaker notes (`Note:`) and two
 * columns (a `|||` line, see `columns.ts`, as the Two Content layout). Raw HTML keeps a safe subset
 * (text, headings, lists, `data:` pictures, a table, and two side-by-side children as two columns;
 * `htmlBlocks`), without its styles; the slides that had any are listed in `custom`. What does not
 * carry, and is counted in `dropped`: other HTML (forms, SVG, video, a third column), remote or
 * unsupported images (SVG, WebP), horizontal rules. An HTML deck is not exported (`html` in `reason`): it is a web page, not
 * slides in layouts, and the model changes it when the user wants a PowerPoint file.
 */
import { Lexer, marked, type Token, type Tokens } from "marked";
import { parseHTML } from "linkedom";
import { deckTitle, parseDeck } from "$lib/utils/slides/deck";
import { splitColumns } from "$lib/utils/slides/columns";

type Run = { text: string; bold?: boolean; italic?: boolean; code?: boolean; link?: string };
type Item = string | { text?: string; runs?: Run[]; children?: Item[] };
type Block = Record<string, unknown>;

export interface PptxSlide {
	layout: "title" | "title_content" | "section" | "title_only" | "two_content";
	title?: string;
	subtitle?: string;
	body?: Block[];
	/** The right column of a two_content slide */
	body_right?: Block[];
	notes?: string;
}

export interface DeckPptx {
	spec: { title: string; slides: PptxSlide[]; theme?: { accent: string } };
	images: Array<{ name: string; bytes: Buffer }>;
	/** What the deck had that a PowerPoint slide here cannot hold; the person is told how many. */
	dropped: { html: number; images: number; rules: number };
	/** The slides (1-based) that were written in HTML: kept as text, lists, pictures and tables, without their design */
	custom: number[];
}

export type DeckPptxResult = DeckPptx | { error: "html" | "empty" | "too_many" };

export const MAX_PPTX_SLIDES = 200;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TITLE = 500;
const IMAGE_DATA_URL = /^data:image\/(png|jpe?g|gif);base64,([A-Za-z0-9+/=\s]+)$/i;
const LINK = /^(https?:\/\/|mailto:)\S+$/;
const SLIDE_COMMENT = /<!--\s*\.slide:([\s\S]*?)-->/i;

/** The slides of a deck's Markdown: split on `---` lines, but never inside a code fence. */
export function splitSlides(body: string): string[] {
	const slides: string[] = [];
	let current: string[] = [];
	let fence: string | null = null;
	for (const line of body.split("\n")) {
		const f = /^\s*(```|~~~)/.exec(line);
		if (f) fence = fence === null ? f[1] : fence === f[1] ? null : fence;
		if (fence === null && /^---[ \t]*$/.test(line)) {
			slides.push(current.join("\n"));
			current = [];
		} else current.push(line);
	}
	slides.push(current.join("\n"));
	return slides.filter((s) => s.trim() !== "");
}

function plain(tokens: Token[] | undefined, fallback = ""): string {
	if (!tokens) return fallback;
	let out = "";
	for (const t of tokens) {
		if (t.type === "br") out += " ";
		else if (t.type === "image") out += "";
		else if ("tokens" in t && Array.isArray(t.tokens)) out += plain(t.tokens as Token[]);
		else if (t.type === "html") out += "";
		else if ("text" in t) out += decode(String((t as { text: string }).text));
	}
	return out.replace(/\s+/g, " ").trim();
}

function decode(text: string): string {
	return text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&");
}

function runs(tokens: Token[] | undefined, style: Omit<Run, "text"> = {}): Run[] {
	const out: Run[] = [];
	for (const t of tokens ?? []) {
		switch (t.type) {
			case "strong":
				out.push(...runs((t as Tokens.Strong).tokens, { ...style, bold: true }));
				break;
			case "em":
				out.push(...runs((t as Tokens.Em).tokens, { ...style, italic: true }));
				break;
			case "del":
				out.push(...runs((t as Tokens.Del).tokens, style));
				break;
			case "codespan":
				out.push({ ...style, text: decode((t as Tokens.Codespan).text), code: true });
				break;
			case "link": {
				const l = t as Tokens.Link;
				const inner = runs(l.tokens, style);
				out.push(...(LINK.test(l.href) ? inner.map((r) => ({ ...r, link: l.href })) : inner));
				break;
			}
			case "br":
				out.push({ ...style, text: " " });
				break;
			case "image":
			case "html":
				break;
			default: {
				const text = decode(String((t as { text?: string }).text ?? ""));
				if (text) out.push({ ...style, text });
			}
		}
	}
	return mergeRuns(out);
}

function mergeRuns(out: Run[]): Run[] {
	// merge neighbours with the same style
	const merged: Run[] = [];
	for (const r of out) {
		const last = merged.at(-1);
		if (
			last &&
			last.bold === r.bold &&
			last.italic === r.italic &&
			last.code === r.code &&
			last.link === r.link
		)
			last.text += r.text;
		else merged.push({ ...r });
	}
	return merged;
}

/** Text fields of a block or item: plain `text` when nothing is formatted, else `runs`. */
function textFields(tokens: Token[] | undefined): { text?: string; runs?: Run[] } {
	return fieldsOfRuns(runs(tokens));
}

function fieldsOfRuns(rs: Run[]): { text?: string; runs?: Run[] } {
	if (rs.length === 0) return { text: "" };
	if (rs.length === 1 && !rs[0].bold && !rs[0].italic && !rs[0].code && !rs[0].link)
		return { text: rs[0].text.slice(0, 5000) };
	return { runs: rs.slice(0, 500) };
}

function listItems(list: Tokens.List): Item[] {
	return list.items.map((item): Item => {
		const head: Token[] = [];
		const children: Item[] = [];
		for (const t of item.tokens) {
			if (t.type === "list") children.push(...listItems(t as Tokens.List));
			else if (t.type === "text" || t.type === "paragraph") {
				const inner = (t as Tokens.Text).tokens;
				head.push(...(inner ?? [t]));
			}
		}
		const fields = textFields(head);
		if (children.length === 0 && fields.text !== undefined) return fields.text;
		return { ...fields, ...(children.length ? { children } : {}) };
	});
}

type Fields = { text?: string; runs?: Run[] };

interface Collected {
	blocks: Block[];
	title?: string;
	titleDepth?: number;
	paragraphs: Tokens.Paragraph[];
	/** The right column: from a `|||` line or two side-by-side elements of an HTML block */
	right?: Block[];
}

const DATA_IMG_TAG = /<img\b[^>]*>/gi;
const SIDE_BY_SIDE =
	/display\s*:\s*(?:inline-)?(?:flex|grid)|(?:^|[\s_-])(?:columns?|cols?|two-?col\w*|grid|flex|row)(?:$|[\s_-])/i;
const NOT_CARRIED = /^<(?:svg|video|audio|canvas|iframe|object|embed|form|button|input)\b/i;
const OPENERS = /<(div|section|ul|ol|table)\b[^>]*>/gi;
const CLOSERS = /<\/(div|section|ul|ol|table)\s*>/gi;

function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Block-level HTML in a Markdown slide, which marked splits at blank lines: an element opened in
 * one HTML token and closed in a later one (with Markdown between) is put back together, so it is
 * read as one piece.
 */
function mergeHtml(tokens: Token[]): Token[] {
	const out: Token[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t.type !== "html") {
			out.push(t);
			continue;
		}
		let raw = t.raw;
		const open = () => (raw.match(OPENERS) ?? []).length - (raw.match(CLOSERS) ?? []).length;
		let j = i;
		while (open() > 0 && j + 1 < tokens.length) raw += tokens[++j].raw;
		if (open() > 0) ((j = i), (raw = t.raw)); // never closed: read it alone
		i = j;
		out.push({ type: "html", raw, text: raw, block: true } as Tokens.HTML);
	}
	return out;
}

export function deckToPptx(content: string): DeckPptxResult {
	const parsed = parseDeck(content);
	if (parsed.mode === "html") return { error: "html" };
	const sources = splitSlides(parsed.body);
	if (sources.length === 0) return { error: "empty" };
	if (sources.length > MAX_PPTX_SLIDES) return { error: "too_many" };

	const images: DeckPptx["images"] = [];
	const dropped = { html: 0, images: 0, rules: 0 };
	const custom: number[] = [];
	let slideHasHtml = false;

	const addImage = (href: string, alt: string | undefined): Block | undefined => {
		const m = IMAGE_DATA_URL.exec(href.trim());
		if (!m) {
			dropped.images++;
			return undefined;
		}
		const bytes = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
		if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
			dropped.images++;
			return undefined;
		}
		const ext = m[1].toLowerCase().replace("jpeg", "jpg");
		const name = `deck-image-${images.length + 1}.${ext}`;
		images.push({ name, bytes });
		return { type: "image", image: name, ...(alt ? { alt: alt.slice(0, 500) } : {}) };
	};
	const imageBlock = (img: Tokens.Image): Block | undefined => addImage(img.href, img.text);

	// ---- the safe subset of HTML: what a PowerPoint slide can hold, read with a real parser ----
	type El = Element;
	const runsOfNode = (node: Node, style: Omit<Run, "text"> = {}): Run[] => {
		const out: Run[] = [];
		for (const child of Array.from(node.childNodes)) {
			if (child.nodeType === 3) {
				const text = (child.textContent ?? "").replace(/\s+/g, " ");
				if (text) out.push({ ...style, text });
				continue;
			}
			if (child.nodeType !== 1) continue;
			const el = child as El;
			const tag = el.tagName.toLowerCase();
			if (tag === "br") out.push({ ...style, text: " " });
			else if (
				tag === "img" ||
				tag === "ul" ||
				tag === "ol" ||
				tag === "svg" ||
				tag === "style" ||
				tag === "script"
			)
				continue;
			else if (tag === "b" || tag === "strong")
				out.push(...runsOfNode(el, { ...style, bold: true }));
			else if (tag === "i" || tag === "em") out.push(...runsOfNode(el, { ...style, italic: true }));
			else if (tag === "code" || tag === "kbd" || tag === "samp")
				out.push(...runsOfNode(el, { ...style, code: true }));
			else if (tag === "a") {
				const href = el.getAttribute("href") ?? "";
				const inner = runsOfNode(el, style);
				out.push(...(LINK.test(href) ? inner.map((r) => ({ ...r, link: href })) : inner));
			} else out.push(...runsOfNode(el, style));
		}
		return out;
	};
	const trimRuns = (rs: Run[]): Run[] => {
		const merged = mergeRuns(rs);
		if (merged.length > 0) merged[0].text = merged[0].text.replace(/^\s+/, "");
		const last = merged.at(-1);
		if (last) last.text = last.text.replace(/\s+$/, "");
		return merged.filter((r) => r.text !== "");
	};
	const fieldsOfNode = (node: Node): Fields => fieldsOfRuns(trimRuns(runsOfNode(node)));
	const domItems = (list: El): Item[] =>
		Array.from(list.children)
			.filter((li) => li.tagName.toLowerCase() === "li")
			.map((li): Item => {
				const children: Item[] = [];
				for (const sub of Array.from(li.children)) {
					const t = sub.tagName.toLowerCase();
					if (t === "ul" || t === "ol") children.push(...domItems(sub));
				}
				const fields = fieldsOfNode(li);
				if (children.length === 0 && fields.text !== undefined) return fields.text;
				return { ...fields, ...(children.length ? { children } : {}) };
			});
	const domTable = (table: El): Block | undefined => {
		const rows = Array.from(table.querySelectorAll("tr")).map((tr) =>
			Array.from(tr.children)
				.filter((c) => /^(th|td)$/i.test(c.tagName))
				.map((c) => collapse(c.textContent ?? "").slice(0, 1000))
		);
		const nonEmpty = rows.filter((r) => r.length > 0);
		if (nonEmpty.length === 0) return undefined;
		return { type: "table", header: nonEmpty[0], rows: nonEmpty.slice(1) };
	};

	const NOTHING = new Set(["br", "hr", "wbr", "style", "script", "template"]);
	const CONTAINERS = new Set([
		"div", "section", "article", "main", "header", "footer", "aside", "figure", "center", "span", "details", "body",
		"nav", "dl", "label", "a", "b", "strong", "i", "em", "small", "u", "mark", "font",
	]); // prettier-ignore
	const PARAGRAPHS = new Set([
		"p",
		"figcaption",
		"dt",
		"dd",
		"summary",
		"caption",
		"address",
		"pre-line",
	]);

	function elementBlocks(el: El, got: Collected, lost: { n: number }): Block[] {
		const tag = el.tagName.toLowerCase();
		if (NOTHING.has(tag)) return [];
		if (/^h[1-6]$/.test(tag)) {
			const text = collapse(el.textContent ?? "").slice(0, MAX_TITLE);
			if (!text) return [];
			if (got.title === undefined && got.blocks.length === 0 && Number(tag[1]) <= 3) {
				got.title = text;
				got.titleDepth = Number(tag[1]);
				return [];
			}
			return [{ type: "paragraph", runs: [{ text, bold: true }] }];
		}
		if (PARAGRAPHS.has(tag)) {
			const out: Block[] = [];
			const f = fieldsOfNode(el);
			if (f.text !== "") out.push({ type: "paragraph", ...f });
			for (const img of Array.from(el.querySelectorAll("img")))
				out.push(...elementBlocks(img, got, lost));
			return out;
		}
		if (tag === "ul" || tag === "ol") {
			const items = domItems(el);
			return items.length ? [{ type: "list", ordered: tag === "ol", items }] : [];
		}
		if (tag === "img") {
			const b = addImage(el.getAttribute("src") ?? "", el.getAttribute("alt") ?? undefined);
			return b ? [b] : [];
		}
		if (tag === "table") {
			const b = domTable(el);
			return b ? [b] : [];
		}
		if (tag === "pre") {
			const text = (el.textContent ?? "").replace(/\n$/, "");
			return text ? [{ type: "code", text: text.slice(0, 50_000) }] : [];
		}
		if (tag === "blockquote") {
			const text = collapse(el.textContent ?? "");
			return text ? [{ type: "quote", text: text.slice(0, 5000) }] : [];
		}
		if (tag === "li") return elementBlocks(el, got, lost);
		if (CONTAINERS.has(tag)) {
			const kids = Array.from(el.children).filter((c) => !NOTHING.has(c.tagName.toLowerCase()));
			const attrs = `${el.getAttribute("style") ?? ""} ${el.getAttribute("class") ?? ""}`;
			if (
				kids.length >= 2 &&
				SIDE_BY_SIDE.test(attrs) &&
				/^(div|section|article|main)$/.test(tag)
			) {
				if (kids.length === 2 && got.right === undefined) {
					const left = elementBlocks(kids[0], got, lost);
					got.right = elementBlocks(kids[1], got, lost);
					return left;
				}
				lost.n++; // three or more columns, or a second pair: read one under the other
			}
			return containerBlocks(el, got, lost);
		}
		lost.n++; // svg, video, canvas, forms, frames ...: nothing a slide here holds
		return [];
	}
	function containerBlocks(el: El, got: Collected, lost: { n: number }): Block[] {
		const out: Block[] = [];
		for (const child of Array.from(el.childNodes)) {
			if (child.nodeType === 3) {
				const text = collapse(child.textContent ?? "");
				if (text) out.push({ type: "paragraph", text: text.slice(0, 5000) });
			} else if (child.nodeType === 1) out.push(...elementBlocks(child as El, got, lost));
		}
		return out;
	}
	/** An HTML block of the slide: marked renders any Markdown inside it, then the DOM is read. */
	function htmlBlocks(raw: string, got: Collected): Block[] {
		if (!raw.trim()) return [];
		slideHasHtml = true;
		const rendered = marked.parse(raw, { async: false, gfm: true }) as string;
		const { document } = parseHTML(
			`<!doctype html><html><body><div id="r">${rendered}</div></body></html>`
		);
		const root = document.getElementById("r");
		const lost = { n: 0 };
		const blocks = root ? containerBlocks(root, got, lost) : [];
		dropped.html += lost.n;
		return blocks;
	}

	/** One slide's Markdown into blocks, in `got` (a column's `got` never takes a title). */
	const collect = (text: string, got: Collected) => {
		for (const t of mergeHtml(Lexer.lex(text))) {
			switch (t.type) {
				case "heading": {
					const h = t as Tokens.Heading;
					if (got.title === undefined) {
						got.title = plain(h.tokens, h.text).slice(0, MAX_TITLE);
						got.titleDepth = h.depth;
					} else {
						got.blocks.push({
							type: "paragraph",
							runs: [{ text: plain(h.tokens, h.text), bold: true }],
						});
					}
					break;
				}
				case "paragraph": {
					const p = t as Tokens.Paragraph;
					const inline = p.tokens ?? [];
					const imgs = inline.filter((x) => x.type === "image") as Tokens.Image[];
					const textual = inline.filter((x) => x.type !== "image" && x.type !== "br");
					if (textual.length > 0 && textual.some((x) => plain([x]) !== "")) {
						got.blocks.push({ type: "paragraph", ...textFields(inline) });
						got.paragraphs.push(p);
					}
					for (const img of imgs) {
						const block = imageBlock(img);
						if (block) got.blocks.push(block);
					}
					// a picture written as an HTML tag inside a paragraph
					for (const x of inline) {
						if (x.type !== "html") continue;
						if (NOT_CARRIED.test(String((x as Tokens.HTML).text))) {
							slideHasHtml = true;
							dropped.html++;
						}
						for (const tag of String((x as Tokens.HTML).text).match(DATA_IMG_TAG) ?? []) {
							slideHasHtml = true;
							const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
							const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
							const block = addImage(src?.[1] ?? src?.[2] ?? "", alt?.[1] ?? alt?.[2]);
							if (block) got.blocks.push(block);
						}
					}
					break;
				}
				case "list":
					got.blocks.push({
						type: "list",
						ordered: (t as Tokens.List).ordered,
						items: listItems(t as Tokens.List),
					});
					break;
				case "table": {
					const tb = t as Tokens.Table;
					got.blocks.push({
						type: "table",
						header: tb.header.map((c) => plain(c.tokens, c.text).slice(0, 1000)),
						rows: tb.rows.map((r) => r.map((c) => plain(c.tokens, c.text).slice(0, 1000))),
						...(tb.align.some((a) => a === "center" || a === "right")
							? { align: tb.align.map((a) => a ?? "left") }
							: {}),
					});
					break;
				}
				case "code":
					got.blocks.push({
						type: "code",
						text: (t as Tokens.Code).text.slice(0, 50_000),
						...((t as Tokens.Code).lang ? { language: (t as Tokens.Code).lang } : {}),
					});
					break;
				case "blockquote": {
					const q = t as Tokens.Blockquote;
					got.blocks.push({ type: "quote", text: plain(q.tokens, q.text).slice(0, 5000) });
					break;
				}
				case "hr":
					dropped.rules++;
					break;
				case "html":
					got.blocks.push(...htmlBlocks(String((t as Tokens.HTML).text), got));
					break;
				default:
					break;
			}
		}
	};

	const slides: PptxSlide[] = sources.map((source, index) => {
		const noteAt = source.search(/^Note:/im);
		let text = noteAt >= 0 ? source.slice(0, noteAt) : source;
		const notes =
			noteAt >= 0
				? source
						.slice(noteAt)
						.replace(/^Note:[ \t]*/i, "")
						.trim()
				: "";
		const hint = SLIDE_COMMENT.exec(text)?.[1] ?? "";
		text = text.replace(/<!--[\s\S]*?-->/g, "");
		const layoutHint = /class\s*=\s*["']([^"']*)["']/i.exec(hint)?.[1] ?? "";
		slideHasHtml = false;

		const got: Collected = { blocks: [], paragraphs: [] };
		const split = splitColumns(text);
		if (split) {
			const right: Collected = { blocks: [], paragraphs: [], title: "" }; // headings stay text here
			collect(`${split.head}\n\n${split.left}`, got);
			collect(split.right, right);
			got.right = right.blocks;
		} else collect(text, got);
		if (slideHasHtml) custom.push(index + 1);

		const slide: PptxSlide = { layout: "title_content" };
		if (got.title) slide.title = got.title;
		const onlyHeading = got.blocks.length === 0 && got.right === undefined;
		const hints = layoutHint.split(/\s+/);
		const titleSlide =
			hints.includes("title") ||
			(index === 0 &&
				!hints.includes("section") &&
				got.titleDepth === 1 &&
				got.right === undefined &&
				got.blocks.every((b) => b.type === "paragraph") &&
				got.blocks.length <= 1);
		if (got.right !== undefined && !hints.includes("title") && !hints.includes("section")) {
			slide.layout = "two_content";
			slide.body = got.blocks;
			slide.body_right = got.right;
		} else if (titleSlide && got.title) {
			slide.layout = "title";
			const sub = got.paragraphs[0] ? plain(got.paragraphs[0].tokens, got.paragraphs[0].text) : "";
			if (sub) slide.subtitle = sub.slice(0, MAX_TITLE);
			else if (got.blocks.length > 0) {
				slide.layout = "title_content";
				slide.body = got.blocks;
			}
		} else if (hints.includes("section") || (onlyHeading && got.title)) {
			slide.layout = onlyHeading ? "section" : "title_content";
			if (!onlyHeading) slide.body = got.blocks;
		} else if (onlyHeading) {
			slide.layout = "title_only";
		} else {
			slide.body = got.blocks;
		}
		if (notes) slide.notes = notes.slice(0, 20_000);
		return slide;
	});

	const accent = parsed.meta.accent;
	const spec: DeckPptx["spec"] = {
		title: deckTitle(parsed).slice(0, MAX_TITLE),
		slides,
		...(accent && /^#[0-9a-f]{6}$/i.test(accent) ? { theme: { accent: accent.slice(1) } } : {}),
	};
	return { spec, images, dropped, custom };
}
