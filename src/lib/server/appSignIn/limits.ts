/** Rate limits of the sign-in endpoints, per address and per user, per process. */
import { createSlidingWindowLimit } from "#lib/server/slidingWindowLimit.ts";

const MINUTE = 60_000;
const limit = (max: number) => createSlidingWindowLimit([{ max, windowMs: MINUTE }]);

const limits = {
	consent: { address: limit(30), user: limit(20) },
	token: { address: limit(120), user: limit(60) },
	revoke: { address: limit(60), user: limit(30) },
};

export type LimitedEndpoint = keyof typeof limits;
export const RETRY_AFTER_S = 60;

export const addressAllowed = (endpoint: LimitedEndpoint, address: string): boolean =>
	limits[endpoint].address.allowed(address);

export const userAllowed = (endpoint: LimitedEndpoint, userKey: string): boolean =>
	limits[endpoint].user.allowed(userKey);

export function clientAddress(event: { getClientAddress: () => string }): string {
	try {
		return event.getClientAddress();
	} catch {
		return "unknown";
	}
}

export function resetAppSignInLimits(): void {
	for (const { address, user } of Object.values(limits)) {
		address.reset();
		user.reset();
	}
}
