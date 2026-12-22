/**
 * Addresses: the Cerea address a user types, and the rules for which URLs need TLS.
 */

/** @param {string} hostname as `URL.hostname` gives it (IPv6 keeps its brackets) */
export function isLoopbackHost(hostname) {
	return (
		hostname === "localhost" ||
		hostname === "[::1]" ||
		/^127(\.\d{1,3}){3}$/.test(hostname) ||
		hostname.endsWith(".localhost")
	);
}

/** https, or http on this computer only. @param {URL} url */
export function isSecureUrl(url) {
	return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
}

/**
 * The Cerea address as typed: with or without a scheme, with or without a base path (`/chat`).
 *
 * @param {string} input
 * @returns {{ ok: true, base: string, origin: string } | { ok: false, error: string }}
 */
export function parseCereaAddress(input) {
	const text = input.trim();
	if (!text) return { ok: false, error: "Enter the address of your Cerea." };
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
		? text
		: `${/^(localhost|127\.|\[::1\])/i.test(text) ? "http" : "https"}://${text}`;
	let url;
	try {
		url = new URL(withScheme);
	} catch {
		return { ok: false, error: "That is not a web address. Check it and try again." };
	}
	if (url.username || url.password) {
		return { ok: false, error: "Leave the user name and password out of the address." };
	}
	// The extension's content security policy cannot name an IPv6 address, so Chrome would block it.
	if (url.hostname === "[::1]") {
		return { ok: false, error: "Use localhost or 127.0.0.1 instead of [::1]." };
	}
	if (!isSecureUrl(url)) {
		return { ok: false, error: "Use an address that starts with https://." };
	}
	const path = url.pathname.replace(/\/+$/, "");
	return { ok: true, base: url.origin + path, origin: url.origin };
}

/**
 * The host permission pattern for a URL. Chrome's match patterns take no port.
 *
 * @param {string} url
 */
export function originPattern(url) {
	const u = new URL(url);
	return `${u.protocol}//${u.hostname}/*`;
}

/**
 * The link's address (PROTOCOL.md §10.9).
 *
 * @param {string} base the Cerea base address
 */
export function linkUrl(base) {
	return `${base.replace(/^http/, "ws")}/api/v2/code/browser`;
}
