/**
 * The server's answer to `/me`, asked once for a page load and shared by whoever needs a feature
 * of it. A failed answer is not kept: the next one asks again.
 */
import type { z } from "zod";
import type { meEndpoint } from "#lib/api/v3/me.ts";
import { apiV3 } from "#lib/utils/apiV3.ts";

export type MeAnswer = z.infer<typeof meEndpoint.response>;

let answer: Promise<MeAnswer> | undefined;

export function meAnswer(): Promise<MeAnswer> {
	answer ??= apiV3<MeAnswer>("/me").catch((err: unknown) => {
		answer = undefined;
		throw err;
	});
	return answer;
}

/** For tests, which stand in another answer. */
export function forgetMeAnswer(): void {
	answer = undefined;
}
