/**
 * How a composer that sends prompts to an agent session notices text that the user did not type
 * (ADR 0156): the reviewer of that session does not count requests in a message that may hold
 * pasted or quoted words.
 */

/** A paste of more than one word; a single word (a path, an address) says nothing by itself. */
export function pastesWords(e: ClipboardEvent): boolean {
	return /\s/.test(e.clipboardData?.getData("text") ?? "");
}

export function dropsText(e: DragEvent): boolean {
	return !!e.dataTransfer?.types.includes("text/plain");
}

/** Undo and redo can bring pasted text back into a box that was emptied since. */
export function restoresText(e: Event): boolean {
	return (e as InputEvent).inputType?.startsWith("history") ?? false;
}
