/** `errorSentence` for the screens that keep something of an account's: projects, knowledge, memory, skills. */
import { page } from "$app/state";
import { ApiV3Error } from "#lib/utils/apiV3.ts";
import { errorSentence } from "#lib/utils/apiV3Sentence.ts";

/**
 * Where the instance has no sign-in there is nothing to sign in to again: the screen says what it
 * gives as `noAccount`.
 */
export function accountSentence(
	err: unknown,
	fallback: string,
	noAccount: () => string,
	withStatus?: (status: number) => string
): string {
	if (
		err instanceof ApiV3Error &&
		err.code === "unauthenticated" &&
		page.data.loginEnabled === false
	) {
		return noAccount();
	}
	return errorSentence(err, fallback, withStatus);
}
