/**
 * Signing out, at both ends.
 *
 * The local session goes first — deleted server-side, cookie cleared — so that
 * a provider round trip which never completes still leaves this app signed
 * out. Then, if the provider advertises an `end_session_endpoint`, the browser
 * is sent there to end the directory's own session and comes back here.
 *
 * Without that second half, signing out did nothing observable: the cookie was
 * cleared, the redirect to `/` re-ran the OIDC flow, and the provider's own
 * still-live session signed the person straight back in with no prompt. That
 * was found by a live check, not by a unit test — nothing in-process can see
 * a browser following a redirect into a directory that remembers it.
 *
 * `POST` only, and that is deliberate: a GET would make signing somebody out
 * something a prefetch, a link preview or an `<img>` could do to them.
 */

import { base } from "#lib/utils/base.ts";
import { collections } from "#lib/server/database.ts";
import { redirect } from "@sveltejs/kit";
import {
	BACKGROUND_COOKIE,
	forgetSessionTokens,
	sameSite,
	secure,
	getOIDCLogoutUrl,
} from "#lib/server/auth.ts";
import { cookiesToClear } from "#lib/server/oidcLogout.ts";
import { appConfig } from "#lib/server/appConfig.ts";

export async function POST({ locals, cookies, url }) {
	// Read before the session row goes: the id token identifies the session
	// being ended, and the provider needs it to honour the redirect back.
	const session = await collections.sessions.findOne({ sessionId: locals.sessionId });
	const idToken = session?.oauth?.idToken;

	await collections.sessions.deleteOne({ sessionId: locals.sessionId });
	await forgetSessionTokens(locals.sessionId);

	cookies.delete(appConfig.COOKIE_NAME, {
		path: "/",
		// So that it works inside the space's iframe
		sameSite,
		secure,
		httpOnly: true,
	});
	// What this browser learned about background access belongs to whoever just signed out: a "0" left
	// behind must not stop the next person here from getting a grant.
	cookies.delete(BACKGROUND_COOKIE, { path: "/" });
	// The other applications on this origin (the Pystino console): one
	// sign-out, not a chat signed out beside a console still signed in.
	for (const cookie of cookiesToClear(appConfig.LOGOUT_ALSO_CLEAR_COOKIES ?? "")) {
		cookies.delete(cookie.name, { path: cookie.path, secure, httpOnly: true });
	}

	const origin = appConfig.PUBLIC_ORIGIN || url.origin;
	const home = `${origin}${base}/`;
	const providerLogout = await getOIDCLogoutUrl(
		{ redirectURI: `${origin}${base}/login/callback` },
		{ url, idToken, postLogoutRedirectUri: home }
	);

	// The provider's page is another origin, which SvelteKit 3's `redirect()` refuses unless told so.
	return providerLogout
		? redirect(302, providerLogout, { external: true })
		: redirect(302, `${base}/`);
}
