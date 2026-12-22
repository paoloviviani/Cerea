/** Rate limits of the sign-in endpoints, per address and per user, per process. */
import { isIPv6 } from "node:net";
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

/**
 * What an address is counted as. One network gets a whole IPv6 /64 and can use any address in it,
 * so the /64 is the client; an IPv4 address written as IPv6 is the IPv4 address.
 */
export function limitKey(address: string): string {
	const plain = address.split("%")[0];
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(plain)?.[1];
	if (mapped) return mapped;
	if (!isIPv6(plain)) return address;
	const [head, tail] = plain.toLowerCase().split("::");
	const groups = (part: string | undefined) => (part ? part.split(":") : []);
	const before = groups(head);
	const after = groups(tail);
	// A dotted ending stands for two groups.
	const written = before.length + after.length + (plain.includes(".") ? 1 : 0);
	const all = [...before, ...Array<string>(Math.max(0, 8 - written)).fill("0"), ...after];
	const prefix = all.slice(0, 4).map((group) => parseInt(group, 16).toString(16));
	return `${prefix.join(":")}::/64`;
}

/** Behind a proxy this is the client's only with `ADDRESS_HEADER` set. */
export function clientAddress(event: { getClientAddress: () => string }): string {
	try {
		return limitKey(event.getClientAddress());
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
