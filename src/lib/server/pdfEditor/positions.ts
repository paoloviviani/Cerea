/**
 * Whether PDF bytes hold `NaN` or `Infinity` where a position belongs, such as
 * `/Rect [NaN NaN NaN NaN]`: an editor that computed a place wrongly writes exactly that, and no
 * reader can draw it. pdf.js saves annotation dictionaries as plain text, so the bytes are read as
 * they are, with no parsing. Linear on any input: an array is followed only over the characters a
 * number array can hold, which never include the `/` that starts the next key.
 */
const POSITION_KEY =
	/\/(?:Rect|QuadPoints|InkList|BBox|Matrix|Vertices|L|CL|RD|MediaBox|CropBox)[\0\t\n\f\r ]*\[/g;

/** Numbers, `NaN`, `Infinity`, white space and the brackets of a nested array (`/InkList`). */
const ARRAY_CHARACTERS = new Set("0123456789.+-eE NaInfity\0\t\n\f\r[]");

export function hasNonFinitePosition(bytes: Buffer): boolean {
	const text = bytes.toString("latin1");
	for (const found of text.matchAll(POSITION_KEY)) {
		const start = found.index + found[0].length;
		let end = start;
		for (let depth = 1; end < text.length && ARRAY_CHARACTERS.has(text[end]); end++) {
			if (text[end] === "[") depth++;
			else if (text[end] === "]" && --depth === 0) break;
		}
		if (/NaN|Infinity/.test(text.slice(start, end))) return true;
	}
	return false;
}
