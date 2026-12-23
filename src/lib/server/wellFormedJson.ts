/**
 * `json`, the output of `JSON.stringify`, with each half of a surrogate pair that stands alone
 * replaced by U+FFFD: strict readers refuse the whole document otherwise. `JSON.stringify` writes
 * such a half as a `\ud…` escape and a whole pair as it is, so only the escapes are looked for,
 * and a document with none costs one search.
 */
export function wellFormedJson(json: string): string {
	if (!json.includes("\\ud")) return json;
	// An even run of backslashes is written text, such as a path, not an escape.
	// The lookbehind lets a match begin only where a run of backslashes does: without it the
	// search is tried again from each one, in time that grows with the square of the run.
	return json.replace(/(?<!\\)((?:\\\\)*)\\ud[89a-f][0-9a-f]{2}/g, "$1\uFFFD");
}
