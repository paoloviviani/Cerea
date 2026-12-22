import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const ACCESS_PREFIX = "cerea_at_";
export const REFRESH_PREFIX = "cerea_rt_";

/** 256 bits, base64url: 43 characters. */
export const randomSecret = (): string => randomBytes(32).toString("base64url");

export const hashSecret = (value: string): string =>
	createHash("sha256").update(value).digest("hex");

export const newAccessToken = (): string => `${ACCESS_PREFIX}${randomSecret()}`;

/**
 * A refresh token starts with a part (22 characters) shared by every token of one sign-in, so that a
 * spent one, however old, is recognised as belonging to it and ends it.
 */
export const newFamily = (): string => randomBytes(16).toString("base64url");
export const newRefreshToken = (family: string): string =>
	`${REFRESH_PREFIX}${family}${randomSecret()}`;

export const isAccessToken = (value: string): boolean => /^cerea_at_[\w-]{43}$/.test(value);

/** The family part of a well-formed refresh token, or null. */
export const familyOf = (value: string): string | null =>
	/^cerea_rt_([\w-]{22})[\w-]{43}$/.exec(value)?.[1] ?? null;

/** RFC 7636: the S256 challenge of a verifier matches the one the code was made for. */
export function verifierMatches(verifier: string, challenge: string): boolean {
	if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
	const made = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
	const stored = Buffer.from(challenge);
	return made.length === stored.length && timingSafeEqual(made, stored);
}
