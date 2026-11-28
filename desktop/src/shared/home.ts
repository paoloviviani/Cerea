/**
 * The profile's home page in the browser panel: the Cerea chat of that profile. The address is
 * stored normalized (its base path included, e.g. "/chat"); the home is the address itself
 * when it already carries that path, otherwise the address with a "/chat" suffix.
 */
export function homeUrl(address: string): string {
	const base = address.replace(/\/+$/, "");
	return base.endsWith("/chat") ? base : `${base}/chat`;
}

/**
 * Whether the Cerea view has left the chat for another page of the same server (the Pystino
 * console at `/console`, say): the page is on the server's origin but outside the profile's base
 * path. Then nothing in the page leads back, and the app's header offers "Back to chat". Not while
 * signing in on another origin, not on a blank view, and never for a Cerea at the server's root
 * (every page of it is "the chat").
 */
export function awayFromChat(
	viewUrl: string | undefined,
	address: string | undefined,
	/** The sign-in provider's issuer: its pages are a sign-in in progress, never "away" (Authelia at /authelia). */
	issuer?: string
): boolean {
	if (!viewUrl || !address) return false;
	try {
		const a = new URL(address);
		const v = new URL(viewUrl);
		const base = a.pathname.replace(/\/+$/, "");
		if (!base || v.origin !== a.origin) return false;
		if (v.pathname === base || v.pathname.startsWith(`${base}/`)) return false;
		if (issuer) {
			const i = new URL(issuer);
			const ip = i.pathname.replace(/\/+$/, "");
			if (i.origin === v.origin && (!ip || v.pathname === ip || v.pathname.startsWith(`${ip}/`)))
				return false;
		}
		return true;
	} catch {
		return false;
	}
}

/** origin + path of a web URL, without its query, hash or a trailing slash; blank on a bad URL. */
function originPath(url: string): string {
	try {
		const u = new URL(url);
		return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
	} catch {
		return "";
	}
}

/** Whether the panel is at home right now: the active tab shows the profile's home page. */
export function isAtHome(activeUrl: string | undefined, address: string): boolean {
	if (!address || !activeUrl) return false;
	const active = originPath(activeUrl);
	return !!active && active === originPath(homeUrl(address));
}

/**
 * Whether the Home button shows: the panel has an active page, the profile has a home page, and
 * that page is not it. An at-home page carries no Home button.
 */
export function homeButtonVisible(
	activeUrl: string | undefined,
	address: string | undefined
): boolean {
	return !!address && !!activeUrl && !isAtHome(activeUrl, address);
}
