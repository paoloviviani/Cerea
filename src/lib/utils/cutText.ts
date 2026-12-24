/**
 * Cutting text by UTF-16 position can halve a surrogate pair, and strict JSON readers, some model
 * providers' among them, refuse a string that holds half of one. Cut a user's or a model's text
 * with `safeSlice`, or run what was cut through `stripLoneSurrogates`.
 */
const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Whether a cut at `at` would fall between the two halves of a pair. */
export const splitsPair = (text: string, at: number): boolean =>
	isHigh(text.charCodeAt(at - 1)) && isLow(text.charCodeAt(at));

/**
 * `text.slice(start, end)`, without half a pair at either end: it can be one character shorter,
 * never longer. With `end` left out, a last high half waiting for its other one is dropped too.
 */
export function safeSlice(text: string, start = 0, end = text.length): string {
	const piece = text.slice(start, end);
	const from = isLow(piece.charCodeAt(0)) ? 1 : 0;
	const to = isHigh(piece.charCodeAt(piece.length - 1)) ? piece.length - 1 : piece.length;
	return from === 0 && to === piece.length ? piece : piece.slice(from, Math.max(from, to));
}

const LONE_SURROGATES = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `text` without any half that stands alone: for text joined from cut pieces. */
export function stripLoneSurrogates(text: string): string {
	return text.replace(LONE_SURROGATES, "");
}
