/**
 * "Clear data for this site" in the browser panel: which origin and which cookies it reaches.
 * Pure functions, so the rule is tested without a browser. The cookie rule needs no list of public
 * suffixes: a browser never stores a cookie on one (`co.uk`), so "the cookie's domain is the host or
 * a parent of it" is exactly "a cookie this site sets or receives". Sibling sites (mail.google.com
 * for www.google.com) and other sites are never matched.
 */

export interface Site {
	/** `https://www.google.com`: what storage is cleared for. */
	origin: string;
	/** `www.google.com`, lower case, no brackets around an IPv6 address. */
	host: string;
	/** What the confirmation names: the host without a leading `www.`. */
	label: string;
}

/** The site of an http(s) page, or null (about:blank, other schemes, junk). */
export function siteOf(url: string): Site | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return null;
	}
	if (u.protocol !== "http:" && u.protocol !== "https:") return null;
	const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (!host) return null;
	return { origin: u.origin, host, label: host.replace(/^www\./, "") };
}

/** An IPv4 or IPv6 literal, or a single-label name such as localhost: none has a parent domain. */
export function hasNoParentDomain(host: string): boolean {
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || !host.includes(".");
}

/** Whether a cookie stored for `cookieDomain` (`.google.com` or `www.google.com`) belongs to `host`. */
export function cookieBelongsToSite(cookieDomain: string, host: string): boolean {
	const d = cookieDomain
		.replace(/^\./, "")
		.replace(/^\[|\]$/g, "")
		.toLowerCase();
	if (!d) return false;
	if (d === host) return true;
	if (hasNoParentDomain(host) || !d.includes(".")) return false;
	return host.endsWith(`.${d}`);
}
