/**
 * The addresses a text holds, as `linkKey` forms. Texts come from outside (pages, connectors), so
 * every pattern and loop here is linear in the length of the text.
 */
import { stripLoneSurrogates } from "#lib/utils/cutText.ts";
import { linkKey } from "#lib/utils/linkKey.ts";
import { addressesInText } from "#lib/utils/webAddress.ts";

const URL_IN_TEXT = /https?:\/\/[^\s<>"`\\|{}^【】]+/gi;
const ENDING_MARKS = ".,;:!?*_'。，、；";
const DOI_IN_TEXT = /\b10\.\d{4,9}\/[^\s<>"`\\|{}^]+/g;
/** A new-style arXiv id (`2101.00001`), or an old one after `arXiv:`. */
const ARXIV_IN_TEXT =
	/(?<![\d./])\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}(?![\d])|(?<=arxiv:\s?)[a-z-]+(?:\.[a-z]{2})?\/\d{7}/gi;

/** Where the brackets stop balancing: `…/a_(b))` ends before the last one. */
function balancedEnd(text: string): number {
	let round = 0;
	let square = 0;
	for (let at = 0; at < text.length; at += 1) {
		if (text[at] === "(") round += 1;
		else if (text[at] === "[") square += 1;
		else if (text[at] === ")" && --round < 0) return at;
		else if (text[at] === "]" && --square < 0) return at;
	}
	return text.length;
}

function trimmed(text: string): string {
	let end = text.length;
	while (end > 0 && ENDING_MARKS.includes(text[end - 1])) end -= 1;
	return text.slice(0, end);
}

/** The ways one run of characters can be read as an address. All are accepted. */
function readings(written: string): string[] {
	const balanced = written.slice(0, balancedEnd(written));
	const first = written.search(/['()\]]/);
	return [
		written,
		trimmed(written),
		trimmed(balanced),
		...(first < 0 ? [] : [trimmed(written.slice(0, first))]),
	];
}

export function keysInText(text: string): Set<string> {
	// An address inside JSON or HTML.
	const plain = text
		.replace(/\\+\//g, "/")
		.replace(/\\+u0026/gi, "&")
		.replace(/&amp;/g, "&");
	const keys = new Set<string>();
	const add = (address: string) => {
		const key = linkKey(address);
		if (key) keys.add(key);
	};
	for (const [written] of plain.matchAll(URL_IN_TEXT)) readings(written).forEach(add);
	// Those written without a scheme, as `example.org/page`.
	addressesInText(plain).forEach(add);
	for (const [written] of plain.matchAll(DOI_IN_TEXT)) {
		for (const doi of readings(written))
			add(`https://doi.org/${encodeURI(stripLoneSurrogates(doi))}`);
	}
	for (const [id] of plain.matchAll(ARXIV_IN_TEXT)) add(`https://arxiv.org/abs/${id}`);
	return keys;
}

/** Every string inside a stored value; the bytes of pictures and sound are not text. */
export function stringsIn(value: unknown, out: string[] = [], depth = 0): string[] {
	if (typeof value === "string") out.push(value);
	else if (value && typeof value === "object" && depth < 20) {
		for (const [name, inner] of Object.entries(value)) {
			if (name !== "data" && name !== "blob") stringsIn(inner, out, depth + 1);
		}
	}
	return out;
}
