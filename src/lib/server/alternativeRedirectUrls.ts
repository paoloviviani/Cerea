import { logger } from "#lib/server/logger.ts";

/**
 * `ALTERNATIVE_REDIRECT_URLS` as a list: a JSON array of strings. Anything else (invalid JSON, not an
 * array) is an empty list. Non-string entries are dropped. Pure; `invalid` says whether the value was
 * unusable so the caller can warn.
 */
export function parseAlternativeRedirectUrls(raw: string | undefined | null): {
	urls: string[];
	invalid: boolean;
} {
	const text = (raw ?? "").trim();
	if (text === "") return { urls: [], invalid: false };
	try {
		const parsed: unknown = JSON.parse(text);
		if (!Array.isArray(parsed)) return { urls: [], invalid: true };
		return { urls: parsed.filter((u): u is string => typeof u === "string"), invalid: false };
	} catch {
		return { urls: [], invalid: true };
	}
}

let warnedFor: string | undefined;

/** True when `candidate` is exactly one of the configured alternative redirect URLs. */
export function isAlternativeRedirectUrl(
	raw: string | undefined | null,
	candidate: string
): boolean {
	const { urls, invalid } = parseAlternativeRedirectUrls(raw);
	if (invalid && warnedFor !== raw) {
		warnedFor = raw ?? undefined;
		// The key name only: the value may carry anything.
		logger.warn(
			"ALTERNATIVE_REDIRECT_URLS is not a JSON array of strings: no alternative redirect URLs are accepted"
		);
	}
	return urls.includes(candidate);
}
