/**
 * Rate limit for the tool calls an MCP App page starts (ADR 0132, section 3): a page is
 * untrusted code and a loop in it must not hammer a connector with the user's credential. In process and
 * per conversation and user, which is the unit a page belongs to. 120 a minute leaves room for an app that
 * saves its work every second through a page-only tool, with a user's clicks on top; a burst of 8 in a
 * second covers the handful of parallel reads a page makes when it loads. A looping page still hits it at once.
 */
import { createSlidingWindowLimit } from "../../slidingWindowLimit";

export const PAGE_CALLS_PER_MINUTE = 120;
/** At most this many calls started within one second: a page that fires them all at once is looping. */
export const PAGE_CALLS_BURST = 8;

const calls = createSlidingWindowLimit([
	{ max: PAGE_CALLS_PER_MINUTE, windowMs: 60_000 },
	{ max: PAGE_CALLS_BURST, windowMs: 1_000 },
]);

/**
 * Records a call and says whether it is allowed. Past the limit nothing is recorded. In process:
 * another replica has its own counter, so the allowance is per replica.
 */
export function pageCallAllowed(key: string, now = Date.now()): boolean {
	return calls.allowed(key, now);
}

/** How long until a call under this key would be allowed. */
export function pageCallWaitMs(key: string, now = Date.now()): number {
	return calls.waitMs(key, now);
}

export function resetPageCallLimit(): void {
	calls.reset();
}
