/**
 * A Markdown deck (ADR 0111) as the `doc_create` pptx spec (ADR 0136, C273): the export that turns
 * a deck shown in the chat into an editable PowerPoint file. Deterministic, no model: each
 * `---` slide becomes one slide in a real layout, so the file keeps the master's look and the
 * user edits it in PowerPoint.
 *
 * What carries over: the slide's first heading (title), a title slide's subtitle, paragraphs
 * with bold, italic, code and links, bullet and numbered lists (nested), one table, images that
 * are `data:` URLs (PNG, JPEG, GIF), code blocks, quotes and the speaker notes (`Note:`). What
 * does not, and is counted in `dropped`: raw HTML, remote or unsupported images (SVG, WebP),
 * horizontal rules. An HTML deck is not exported (`html` in `reason`): it is a web page, not
 * slides in layouts, and the model changes it when the user wants a PowerPoint file.
 */
import { Lexer, type Token, type Tokens } from "marked";
import { deckTitle, parseDeck } from "$lib/utils/slides/deck";

type Run = { text: string; bold?: boolean; italic?: boolean; code?: boolean; link?: string };
type Item = string | { text?: string; runs?: Run[]; children?: Item[] };
type Block = Record<string, unknown>;

export interface PptxSlide {
	layout: "title" | "title_content" | "section" | "title_only";
	title?: string;
	subtitle?: string;
	body?: Block[];
	notes?: string;
}

export interface DeckPptx {
	spec: { title: string; slides: PptxSlide[]; theme?: { accent: string } };
	images: Array<{ name: string; bytes: Buffer }>;
	/** What the deck had that a PowerPoint slide here cannot hold; the person is told how many. */
	dropped: { html: number; images: number; rules: number };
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
	const rs = runs(tokens);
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

interface Collected {
	blocks: Block[];
	title?: string;
	titleDepth?: number;
	paragraphs: Tokens.Paragraph[];
}

export function deckToPptx(content: string): DeckPptxResult {
	const parsed = parseDeck(content);
	if (parsed.mode === "html") return { error: "html" };
	const sources = splitSlides(parsed.body);
	if (sources.length === 0) return { error: "empty" };
	if (sources.length > MAX_PPTX_SLIDES) return { error: "too_many" };

	const images: DeckPptx["images"] = [];
	const dropped = { html: 0, images: 0, rules: 0 };

	const imageBlock = (img: Tokens.Image): Block | undefined => {
		const m = IMAGE_DATA_URL.exec(img.href.trim());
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
		return { type: "image", image: name, ...(img.text ? { alt: img.text.slice(0, 500) } : {}) };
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

		const got: Collected = { blocks: [], paragraphs: [] };
		for (const t of Lexer.lex(text)) {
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
					if (String((t as Tokens.HTML).text).trim()) dropped.html++;
					break;
				default:
					break;
			}
		}

		const slide: PptxSlide = { layout: "title_content" };
		if (got.title) slide.title = got.title;
		const onlyHeading = got.blocks.length === 0;
		const titleSlide =
			layoutHint.split(/\s+/).includes("title") ||
			(index === 0 &&
				!layoutHint.split(/\s+/).includes("section") &&
				got.titleDepth === 1 &&
				got.blocks.every((b) => b.type === "paragraph") &&
				got.blocks.length <= 1);
		if (titleSlide && got.title) {
			slide.layout = "title";
			const sub = got.paragraphs[0] ? plain(got.paragraphs[0].tokens, got.paragraphs[0].text) : "";
			if (sub) slide.subtitle = sub.slice(0, MAX_TITLE);
			else if (got.blocks.length > 0) {
				slide.layout = "title_content";
				slide.body = got.blocks;
			}
		} else if (layoutHint.split(/\s+/).includes("section") || (onlyHeading && got.title)) {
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
	return { spec, images, dropped };
}
