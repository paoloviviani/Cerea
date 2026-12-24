/**
 * How a composer that sends prompts to an agent session notices text that the user did not type
 * (ADR 0156): the reviewer of that session does not count requests in a message that may hold
 * pasted or quoted words.
 */

/** Writing that does not put spaces between words: a sentence there has none. */
const UNSPACED =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** The longest paste without spaces that may be anything and still count as one word. */
const WORD_CHARS = 40;
/** Past this nothing is taken for one address or path. */
const ADDRESS_CHARS = 2000;
const ONE_URL = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
/** Names joined by `/` or `\`, from a root or not. */
const ONE_PATH = /^[\p{L}\p{M}\p{N}._~@%+=#:()[\]-]*(?:[/\\][\p{L}\p{M}\p{N}._~@%+=#:()[\]-]*)+$/u;

/**
 * A paste of more than one word; a single word (a path, an address) says nothing by itself. Without
 * spaces it still counts when it is long and no URL or path, or in writing that uses none.
 */
export function pastesWords(e: ClipboardEvent): boolean {
	const text = e.clipboardData?.getData("text") ?? "";
	if (/\s/.test(text) || UNSPACED.test(text)) return true;
	if (text.length <= WORD_CHARS) return false;
	return text.length > ADDRESS_CHARS || (!ONE_URL.test(text) && !ONE_PATH.test(text));
}

export function dropsText(e: DragEvent): boolean {
	return !!e.dataTransfer?.types.includes("text/plain");
}

/** Undo and redo can bring pasted text back into a box that was emptied since. */
export function restoresText(e: Event): boolean {
	return (e as InputEvent).inputType?.startsWith("history") ?? false;
}
