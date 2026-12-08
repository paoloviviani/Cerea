/**
 * Two columns in a Markdown deck (ADR 0111, ADR 0136). A line of exactly `|||` on a slide ends the
 * left column and starts the right one:
 *
 *     ## Before and after
 *
 *     - the left column
 *
 *     |||
 *
 *     ![a picture](data:image/png;base64,...)
 *
 * The title is the `#` or `##` heading on the slide's first line; it stays above the columns, and a
 * `###` heading at the top of a column is that column's heading. Blank lines around the `|||` keep it
 * a paragraph of its own: right after a list line it would be read as part of that item. `Note:` ends the right column. Only
 * the first `|||` of a slide separates; a second stays as text. Three bars, on a line of their own,
 * are plain Markdown that no editor treats as anything but a paragraph, so the deck reads the same
 * in a text editor, in the document editor (which keeps it as written) and in reveal.js; a slide
 * comment or a block marker would not survive an editor that rewrites the text it touches.
 *
 * The live deck and the print page get the two columns as `div`s (`expandColumns`, a CSS grid); the
 * PowerPoint export reads the same split (`splitColumns`) and makes the Two Content layout.
 */

export const COLUMN_SEPARATOR = /^\|\|\|[ \t]*$/;
const FENCE = /^\s*(```|~~~)/;
const TITLE = /^#{1,2}[ \t]+\S/;

export interface ColumnSplit {
	/** The slide's title line (and anything before it); empty when the slide has none */
	head: string;
	left: string;
	right: string;
}

/** The slide's Markdown (notes already taken off) as title, left and right; null without a `|||`. */
export function splitColumns(slide: string): ColumnSplit | null {
	const lines = slide.split("\n");
	let fence: string | null = null;
	let at = -1;
	for (let i = 0; i < lines.length; i++) {
		const f = FENCE.exec(lines[i]);
		if (f) fence = fence === null ? f[1] : fence === f[1] ? null : fence;
		if (fence === null && COLUMN_SEPARATOR.test(lines[i])) {
			at = i;
			break;
		}
	}
	if (at < 0) return null;
	const before = lines.slice(0, at);
	// The first line with content, ignoring blank lines and slide comments
	let first = 0;
	while (
		first < before.length &&
		(before[first].trim() === "" || /^\s*<!--.*-->\s*$/.test(before[first]))
	)
		first++;
	const titled = first < before.length && TITLE.test(before[first]);
	const headEnd = titled ? first + 1 : 0;
	return {
		head: before.slice(0, headEnd).join("\n"),
		left: before.slice(headEnd).join("\n"),
		right: lines.slice(at + 1).join("\n"),
	};
}

/** A column's Markdown inside its `div`: the blank lines make Markdown (not HTML) of what is inside. */
function wrap(split: ColumnSplit): string {
	return [
		split.head,
		'<div class="cerea-cols"><div class="cerea-col">',
		"",
		split.left.trim(),
		"",
		'</div><div class="cerea-col">',
		"",
		split.right.trim(),
		"",
		"</div></div>",
	].join("\n");
}

/**
 * A deck's Markdown with every two-column slide written as `div`s, for reveal.js and the print
 * page. Slides without `|||` come back byte for byte. Fences are respected: a `|||` or `---`
 * inside code is code.
 */
export function expandColumns(body: string): string {
	if (!body.includes("|||")) return body;
	const out: string[] = [];
	let current: string[] = [];
	let fence: string | null = null;
	const flush = () => {
		const noteAt = current.findIndex((l) => /^Note:/i.test(l));
		const main = (noteAt >= 0 ? current.slice(0, noteAt) : current).join("\n");
		const split = splitColumns(main);
		if (!split) out.push(...current);
		else {
			out.push(wrap(split));
			if (noteAt >= 0) out.push("", ...current.slice(noteAt));
		}
		current = [];
	};
	for (const line of body.split("\n")) {
		const f = FENCE.exec(line);
		if (f) fence = fence === null ? f[1] : fence === f[1] ? null : fence;
		if (fence === null && /^---[ \t]*$/.test(line)) {
			flush();
			out.push(line);
		} else current.push(line);
	}
	flush();
	return out.join("\n");
}
