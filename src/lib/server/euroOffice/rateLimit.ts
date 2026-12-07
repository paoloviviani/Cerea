import { createSlidingWindowLimit } from "$lib/server/slidingWindowLimit";

/**
 * Rate limits for the two routes the Document Server calls. A server saves a file a few times a
 * session, so the limits are generous for it and tight for anything else: a leaked link or a
 * scanner hammering the route is refused before the secret is even checked. In process, like the
 * other limits (each replica counts for itself).
 *
 * - per caller address: the Document Server is one address for every user of the deployment.
 * - per link (one file of one conversation): a loop on one file is stopped without touching the rest.
 */
export const CALLER_PER_MINUTE = 600;
export const CALLER_BURST_PER_SECOND = 40;
export const LINK_PER_MINUTE = 30;

const callers = createSlidingWindowLimit([
	{ max: CALLER_PER_MINUTE, windowMs: 60_000 },
	{ max: CALLER_BURST_PER_SECOND, windowMs: 1_000 },
]);
const links = createSlidingWindowLimit([{ max: LINK_PER_MINUTE, windowMs: 60_000 }]);

/** Records a call from this address; false once it is over the limit. */
export function callerAllowed(address: string | undefined, now = Date.now()): boolean {
	return callers.allowed(address || "unknown", now);
}

/** Records a call for this file of this conversation; false once it is over the limit. */
export function linkAllowed(conversationId: string, name: string, now = Date.now()): boolean {
	return links.allowed(`${conversationId}\0${name}`, now);
}

export function resetEuroOfficeLimits(): void {
	callers.reset();
	links.reset();
}
