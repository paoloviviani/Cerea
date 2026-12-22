/**
 * The deployment's browser-use settings (ADR 0116, ADR 0144), all administrator-only and stored in the
 * chat's `config`: off by default, with a file limit and site lists. (`CHAT_BROWSER_MODEL`, `_MAX_STEPS`,
 * `_MAX_TOKENS` and `_MAX_SECONDS` belonged to the retired browsing agent and are ignored.)
 *
 * | key                        | meaning                                              | default     |
 * |----------------------------|------------------------------------------------------|-------------|
 * | CHAT_BROWSER_ENABLED       | users are offered browser setup (exactly `"true"`)   | off         |
 * | CHAT_BROWSER_MAX_FILE_MB   | the largest file the browser may download into the   | 100         |
 * |                            | chat, in MB (1 to 1024)                              |             |
 * | CHAT_BROWSER_SITES_ALLOW   | hosts where commit actions need no approval          | none        |
 * | CHAT_BROWSER_SITES_DENY    | hosts the browser may not use at all                 | none        |
 */

import { parseSiteList, type SiteRules } from "./siteRules";
import { DEFAULT_MAX_FILE_BYTES, HARD_MAX_FILE_BYTES, MIN_MAX_FILE_BYTES } from "./contract";
import { appConfig } from "#lib/server/appConfig.ts";

const MB = 1024 * 1024;

/** The most bytes of one file, in MB (1024 * 1024 bytes): the default and the bounds an administrator's number is clamped to. */
export const BROWSER_FILE_MB = {
	default: DEFAULT_MAX_FILE_BYTES / MB,
	min: MIN_MAX_FILE_BYTES / MB,
	max: HARD_MAX_FILE_BYTES / MB,
} as const;

export interface BrowserSettings {
	enabled: boolean;
	/** The most bytes of one file the browser may download into the chat. */
	maxFileBytes: number;
	rules: SiteRules;
}

export function browserEnabled(): boolean {
	return appConfig.CHAT_BROWSER_ENABLED;
}

/** The file limit in bytes: a whole number of MB within the bounds; the default when empty or not a number. */
export function fileLimitBytes(raw: string | undefined): number {
	const parsed = Number.parseInt(raw ?? "", 10);
	const mb = Number.isFinite(parsed)
		? Math.min(BROWSER_FILE_MB.max, Math.max(BROWSER_FILE_MB.min, parsed))
		: BROWSER_FILE_MB.default;
	return mb * MB;
}

export function browserSettings(): BrowserSettings {
	return {
		enabled: browserEnabled(),
		maxFileBytes: fileLimitBytes(appConfig.CHAT_BROWSER_MAX_FILE_MB),
		rules: {
			allow: parseSiteList(appConfig.CHAT_BROWSER_SITES_ALLOW),
			deny: parseSiteList(appConfig.CHAT_BROWSER_SITES_DENY),
		},
	};
}
