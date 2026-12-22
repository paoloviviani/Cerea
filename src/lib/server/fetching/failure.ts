/**
 * Whether asking for a page again could end differently. Callers that remember
 * failures (`web_fetch`) classify by type, never by the words of the message.
 */
import { FetchStatusError } from "./status";

/** A failure that stays: a blocked address, content that is too large or cannot be read. */
export class PermanentFetchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PermanentFetchError";
	}
}

/** Statuses that say "later", not "no". */
const TEMPORARY_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);

export function isPermanentStatus(status: number): boolean {
	return status >= 400 && status < 500 && !TEMPORARY_STATUSES.has(status);
}

/**
 * True for a failure that will not go away. Anything not known to be that
 * (timeouts, network errors, 408/425/429, 5xx) counts as temporary. The causes
 * are followed: `fetch` wraps what the address guard threw while connecting.
 */
export function isPermanentFetchFailure(error: unknown): boolean {
	let current = error;
	for (let depth = 0; depth < 5 && current; depth += 1) {
		if (current instanceof PermanentFetchError) return true;
		if (current instanceof FetchStatusError) return isPermanentStatus(current.status);
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}
