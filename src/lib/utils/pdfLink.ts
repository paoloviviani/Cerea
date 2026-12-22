import { parseExternalUrl } from "#lib/utils/externalLink.ts";

/**
 * A link found inside a PDF, if it is one we may offer to open: http(s) (no
 * credentials in it) or mailto. A PDF is untrusted, so `javascript:`, `file:`,
 * launch actions and every other scheme come out as undefined.
 */
export function parsePdfLink(href: unknown): URL | undefined {
	const web = parseExternalUrl(href);
	if (web) return web;
	if (typeof href !== "string" || !/^mailto:/i.test(href)) return undefined;
	try {
		return new URL(href);
	} catch {
		return undefined;
	}
}
