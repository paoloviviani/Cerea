/** The sentence to show a user for a failed `/api/v3` call, beside `apiV3.ts`. */
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { m } from "#lib/paraglide/messages.js";
import { ApiV3Error } from "#lib/utils/apiV3.ts";

/** The server words these for an app's author, in English: the interface has its own sentence. */
const OWN_SENTENCE: ReadonlySet<ErrorCode> = new Set(["gateway_unavailable", "internal"]);

/**
 * The server's sentence for a refusal the user can act on; "sign in again" for a lost sign-in;
 * otherwise, and when something other than Cerea answered, `withStatus`. `fallback` is for what was thrown without a sentence.
 */
export function errorSentence(
	err: unknown,
	fallback: string,
	withStatus = (status: number): string => m["app.gateway.answered"]({ status })
): string {
	if (!(err instanceof ApiV3Error)) return err instanceof Error ? err.message : fallback;
	// Trying again cannot work, whatever the screen says about its other failures.
	if (err.code === "unauthenticated") return m["app.signed_out"]();
	if (!err.code || OWN_SENTENCE.has(err.code)) return withStatus(err.status);
	return err.message;
}
