/**
 * The one rule, for the page and the server alike, on whether bytes hold a signature with a value
 * that pdf.js's `getSignatures()` may not list (a form that does not announce itself).
 */
const BYTE_RANGE = "/ByteRange";
/** The longest `/ByteRange [0 b c d]` that is read. */
const SPAN = 200;

/**
 * A signature's `/ByteRange [0 b c d]`, with the two spans inside the file. A signature dictionary
 * cannot sit in a compressed object stream (the range is over the file's own bytes). An empty
 * signature field has none, and a placeholder that was never filled in does not match.
 */
export function hasSignatureByteRange(bytes: Uint8Array): boolean {
	let seen = 0;
	for (let at = bytes.indexOf(0x2f); at >= 0 && seen < 1000; at = bytes.indexOf(0x2f, at + 1)) {
		let i = 1;
		while (i < BYTE_RANGE.length && bytes[at + i] === BYTE_RANGE.charCodeAt(i)) i += 1;
		if (i < BYTE_RANGE.length) continue;
		seen += 1;
		const match = /^\/ByteRange\s*\[\s*0\s+(\d{1,12})\s+(\d{1,12})\s+(\d{1,12})\s*\]/.exec(
			String.fromCharCode(...bytes.subarray(at, at + SPAN))
		);
		if (!match) continue;
		const [, firstLength, secondStart, secondLength] = match.map(Number);
		if (firstLength < secondStart && secondStart + secondLength <= bytes.length) return true;
	}
	return false;
}
