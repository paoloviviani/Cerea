/** The warnings shown beside a link an ask wants opened. */
import { m } from "#lib/paraglide/messages.js";

/** Hosts that only exist inside a network the user did not choose to expose. */
const isPrivateHost = (host: string) =>
	host === "localhost" ||
	host.endsWith(".localhost") ||
	host.endsWith(".local") ||
	host.endsWith(".internal") ||
	host === "::1" ||
	host === "[::1]" ||
	/^127\./.test(host) ||
	/^10\./.test(host) ||
	/^192\.168\./.test(host) ||
	/^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
	/^169\.254\./.test(host);

/** The spec asks clients to flag ambiguous or suspicious link targets, punycode included. */
export function urlWarningsFor(url: string): string[] {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return [m["chat.elicitation.url_unreadable"]()];
	}
	const out: string[] = [];
	if (/(^|\.)xn--/i.test(parsed.hostname)) {
		out.push(m["chat.elicitation.url_lookalike"]());
	}
	if (parsed.protocol !== "https:") out.push(m["chat.elicitation.url_insecure"]());
	if (isPrivateHost(parsed.hostname)) out.push(m["chat.elicitation.url_private"]());
	return out;
}
