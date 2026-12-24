/**
 * Where the pictures of a Markdown text are: the one finder of the assistant's placement
 * (`artifactEdits/placePictures.ts`) and of the exports (`nativeExport.ts`). It is a CommonMark
 * parser (`mdast-util-from-markdown`, with GFM tables as the reading view has them), so code, HTML,
 * quotes, lists, escapes and titles are read the way they are drawn. Reference-style pictures
 * (`![a][b]`) are not listed.
 */
import { fromMarkdown, type Extension } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";

export interface PictureSpan {
	/** The address as written in the source, angle brackets included. */
	addressStart: number;
	addressEnd: number;
	/** The address with escapes, character references and angle brackets resolved. */
	address: string;
	alt: string;
}

/**
 * The most `](` a text may have and still be parsed. The parser's time grows with the square of the
 * links and pictures it has to try (measured: 200 KB of `![a](b ` takes 5 s); at this many the worst
 * flat text of 500 000 characters stays under 0.5 s.
 */
export const MAX_SCANNED_LINKS = 2000;
/** The deepest a line may nest quotes and lists; 100 000 `>` take 25 s to parse. */
const MAX_NESTING = 100;
const TOO_DEEP = new RegExp(`^(?:[ \\t]*(?:>|(?:[-+*]|\\d{1,9}[.)])[ \\t])){${MAX_NESTING}}`, "m");

/**
 * Pictures inside pictures' alt texts cost closers times depth: the sum of the depths is bounded
 * (2000 nested pictures took 3 s).
 */
const MAX_NESTED_CLOSERS = 100_000;

function nestsTooDeep(text: string): boolean {
	let depth = 0;
	let sum = 0;
	for (const [token] of text.matchAll(/!\[|\]\(/g)) {
		if (token === "![") depth++;
		else if (depth > 0) sum += --depth;
	}
	return sum > MAX_NESTED_CLOSERS;
}

/** The text is past what is parsed; the message is safe to show. */
export class PictureScanError extends Error {
	constructor() {
		super(
			`The document has too many links (over ${MAX_SCANNED_LINKS}) or lists and quotes nested over ${MAX_NESTING} deep to look for its pictures.`
		);
		this.name = "PictureScanError";
	}
}

/** The head of a `data:` picture, and what ends its base64 payload. */
const DATA_HEAD = /data:image\/[a-z0-9.+-]{1,40};base64,/gi;
const PAST_BASE64 = /[^a-z0-9+/=]/gi;
/** Shorter payloads are left to the parser. */
const LONG_PAYLOAD = 256;
const STAND_IN = /\uE000(\d+)\uE000/g;

/** `markdown` with each long `data:` payload replaced by a short stand-in, and the way back. */
function shorten(markdown: string) {
	const payloads: string[] = [];
	/** Ends of the stand-ins in the short text, with how much was cut up to there. */
	const cuts: Array<{ at: number; removed: number }> = [];
	let removed = 0;
	let short = "";
	let copied = 0;
	DATA_HEAD.lastIndex = 0;
	// Two searches, not one pattern: a repetition over megabytes overflows the engine's stack.
	for (let head = DATA_HEAD.exec(markdown); head; head = DATA_HEAD.exec(markdown)) {
		const from = DATA_HEAD.lastIndex;
		PAST_BASE64.lastIndex = from;
		const to = PAST_BASE64.exec(markdown)?.index ?? markdown.length;
		DATA_HEAD.lastIndex = to;
		if (to - from < LONG_PAYLOAD) continue;
		const standIn = `\uE000${payloads.push(markdown.slice(from, to)) - 1}\uE000`;
		short += markdown.slice(copied, from) + standIn;
		copied = to;
		removed += to - from - standIn.length;
		cuts.push({ at: short.length, removed });
	}
	short += markdown.slice(copied);
	return {
		short,
		offset(at: number) {
			let low = 0;
			let high = cuts.length;
			while (low < high) {
				const middle = (low + high) >> 1;
				if (cuts[middle].at <= at) low = middle + 1;
				else high = middle;
			}
			return at + (low ? cuts[low - 1].removed : 0);
		},
		restore: (text: string) =>
			payloads.length
				? text.replace(STAND_IN, (all, i: string) => payloads[Number(i)] ?? all)
				: text,
	};
}

interface Found {
	node: { type: string; url?: string; alt?: string | null };
	start: number;
	end: number;
}

interface TreeNode {
	type: string;
	position?: { start: { offset?: number }; end: { offset?: number } };
	children?: TreeNode[];
}

function parse(text: string) {
	const found: Found[] = [];
	// The one place the destination's own offsets are known. It also sees a picture inside another's
	// alt text, which the tree no longer holds.
	const positions: Extension = {
		exit: {
			resourceDestination(token) {
				const node = this.stack[this.stack.length - 1] as Found["node"];
				found.push({ node, start: token.start.offset, end: token.end.offset });
			},
		},
	};
	const tree: TreeNode = fromMarkdown(text, {
		// Emphasis never decides where a picture is, and its resolution is quadratic.
		extensions: [gfmTable(), { disable: { null: ["attention"] } }],
		mdastExtensions: [gfmTableFromMarkdown(), positions],
	});
	return { tree, found: found.filter((f) => f.node.type === "image") };
}

/** The source ranges of the plain text of a tree. */
function textRanges(tree: TreeNode): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	const open = [tree];
	for (let node = open.pop(); node; node = open.pop()) {
		const { start, end } = node.position ?? {};
		if (node.type === "text" && start?.offset !== undefined && end?.offset !== undefined) {
			ranges.push([start.offset, end.offset]);
		}
		for (const child of node.children ?? []) open.push(child);
	}
	return ranges.sort((a, b) => a[0] - b[0]);
}

// One way only to read any character, so that a failed match costs one pass.
const OPENER = /!\[((?:\\.|[^[\]\\\n\r]|\[(?:\\.|[^[\]\\\n\r])*\])*)\]\(/g;
const DESTINATION = /((?:[^()\]\n\r]|\](?!\()|\((?:[^()\]\n\r]|\](?!\())*\))*)\)/y;
const PICTURE_NAME = /\.(png|jpe?g|gif|webp|avif|svg)$/i;

/** The address of `address "title"`, as offsets into it. */
function withoutTitle(inside: string): { start: number; address: string } {
	let text = inside.trimEnd();
	const quote = text.at(-1);
	if (quote === '"' || quote === "'") {
		const open = text.lastIndexOf(quote, text.length - 2);
		if (open > 0 && /\s/.test(text[open - 1])) text = text.slice(0, open).trimEnd();
	}
	const address = text.trimStart();
	return { start: text.length - address.length, address };
}

/**
 * `![a](my chart.png)`: not CommonMark, so the parser leaves it as text, but models write it. Only
 * inside plain text, only with a picture's extension, on one line.
 */
function spacedNames(text: string, ranges: Array<[number, number]>): PictureSpan[] {
	/** The range holding `at`, if any. */
	const within = (at: number) => {
		let low = 0;
		let high = ranges.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (ranges[middle][0] <= at) low = middle + 1;
			else high = middle;
		}
		const range = ranges[low - 1];
		return range && at < range[1] ? range : undefined;
	};
	const found: PictureSpan[] = [];
	OPENER.lastIndex = 0;
	for (let open = OPENER.exec(text); open; open = OPENER.exec(text)) {
		let escapes = 0;
		while (text[open.index - escapes - 1] === "\\") escapes++;
		const from = open.index + open[0].length;
		const range = within(from - 2);
		if (escapes % 2 || !within(open.index) || !range) continue;
		DESTINATION.lastIndex = from;
		const match = DESTINATION.exec(text);
		if (!match || DESTINATION.lastIndex > range[1]) continue;
		const { start, address } = withoutTitle(match[1]);
		if (!/\s/.test(address) || address.startsWith("<") || !PICTURE_NAME.test(address)) continue;
		found.push({
			addressStart: from + start,
			addressEnd: from + start + address.length,
			address: address.replace(/\\([!-/:-@[-`{-~])/g, "$1"),
			alt: open[1],
		});
	}
	return found;
}

/**
 * The pictures of a Markdown text in the order of their addresses, one inside another's alt text
 * included. `spacedNames` also lists an unbracketed file name with spaces. Throws `PictureScanError`.
 */
export function findPictures(markdown: string, options?: { spacedNames?: boolean }): PictureSpan[] {
	const first = markdown.indexOf("![");
	if (first === -1 || markdown.indexOf("](", first + 2) === -1) return [];
	// The parser drops a byte order mark, which would shift every offset.
	const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
	const { short, offset, restore } = shorten(markdown.slice(bom));
	let links = 0;
	for (let at = short.indexOf("]("); at !== -1; at = short.indexOf("](", at + 2)) links++;
	if (links > MAX_SCANNED_LINKS || TOO_DEEP.test(short) || nestsTooDeep(short)) {
		throw new PictureScanError();
	}

	const { tree, found } = parse(short);
	const pictures: PictureSpan[] = found.map(({ node, start, end }) => ({
		addressStart: start,
		addressEnd: end,
		address: node.url ?? "",
		alt: node.alt ?? "",
	}));
	if (options?.spacedNames) pictures.push(...spacedNames(short, textRanges(tree)));
	return pictures
		.sort((a, b) => a.addressStart - b.addressStart)
		.map((p) => ({
			addressStart: offset(p.addressStart) + bom,
			addressEnd: offset(p.addressEnd) + bom,
			address: restore(p.address),
			alt: restore(p.alt),
		}));
}

/** `markdown` with each listed address replaced; one `swap` gives nothing for keeps its bytes. */
export function replaceAddresses(
	markdown: string,
	pictures: readonly PictureSpan[],
	swap: (picture: PictureSpan) => string | undefined
): string {
	const swaps = pictures.map((picture) => ({ picture, next: swap(picture) }));
	let out = markdown;
	// Last first, so the earlier offsets stay good, also for a picture inside another's alt text.
	swaps.sort((a, b) => b.picture.addressStart - a.picture.addressStart);
	for (const { picture, next } of swaps) {
		if (next === undefined) continue;
		out = out.slice(0, picture.addressStart) + next + out.slice(picture.addressEnd);
	}
	return out;
}
