/** The panel's calls to `/api/v3`, refused as its components already read a refusal. */

import { flagCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { apiV3, ApiV3Error, type ApiV3Options } from "#lib/utils/apiV3.ts";
import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
import { CodeApiError } from "#lib/code/client.ts";

/** What a refused call is thrown as; anything else (an abort, no network) as it is. */
export function codeError(err: unknown, badInput?: string): unknown {
	if (!(err instanceof ApiV3Error)) return err;
	// Flip the shared flag so the whole panel drops what it holds and shows the one card.
	if (err.code === "reauth_required") {
		flagCodeReauth();
		return new CodeApiError(
			"Your sign-in is older than 7 days. Sign in again.",
			err.status,
			err.code
		);
	}
	// The server's own sentence for a request off its contract is for an app's author.
	const sentence =
		badInput && err.code === "invalid_request" && err.fields.length > 0
			? badInput
			: errorSentence(err, err.message);
	return new CodeApiError(sentence, err.status, err.code);
}

export interface CodeV3Options extends ApiV3Options {
	/** Shown when what was typed is off the contract. */
	badInput?: string;
}

/** `apiV3`, throwing a `CodeApiError`. */
export async function codeV3<T = void>(path: string, options: CodeV3Options = {}): Promise<T> {
	const { badInput, ...rest } = options;
	try {
		return await apiV3<T>(path, rest);
	} catch (err) {
		throw codeError(err, badInput);
	}
}

/** The query naming a computer, a workspace and whatever else; undefined values are left out. */
export function where(
	computerId: string,
	rest: Record<string, string | undefined> = {}
): URLSearchParams {
	const query = new URLSearchParams({ computerId });
	for (const [key, value] of Object.entries(rest)) {
		if (value !== undefined) query.set(key, value);
	}
	return query;
}
