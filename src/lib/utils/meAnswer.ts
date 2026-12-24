/**
 * The server's answer to `/me`, asked once and shared by whoever needs a feature of it, for a
 * minute: what is on can change while a page stays open. A failed answer is not kept: the next one
 * asks again.
 */
import type { z } from "zod";
import type { meEndpoint } from "#lib/api/v3/me.ts";
import { apiV3 } from "#lib/utils/apiV3.ts";

export type MeAnswer = z.infer<typeof meEndpoint.response>;

const KEPT_MS = 60_000;

let answer: Promise<MeAnswer> | undefined;
let askedAt = 0;

export function meAnswer(): Promise<MeAnswer> {
	if (answer && Date.now() - askedAt < KEPT_MS) return answer;
	const asked = apiV3<MeAnswer>("/me").catch((err: unknown) => {
		// A later question may already stand in its place.
		if (answer === asked) answer = undefined;
		throw err;
	});
	askedAt = Date.now();
	answer = asked;
	return asked;
}

/** For tests, which stand in another answer. */
export function forgetMeAnswer(): void {
	answer = undefined;
}
