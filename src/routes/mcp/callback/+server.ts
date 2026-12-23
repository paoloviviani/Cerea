/**
 * Where a connector's authorization server sends the browser back (ADR 0064).
 *
 * This route is the reason this feature is straightforward rather than the
 * ordeal ADR 0063 records: the redirect URI is ours, so it is a path we
 * already serve on an origin the provider can reach, and there is no
 * `localhost`, no tunnel and nothing to negotiate.
 *
 * It is a `GET`, because a redirect is a GET — the CSRF concern a GET usually
 * raises is answered instead by the `state` parameter, which was issued to
 * *this user* and is single-use. A code arriving with a state we did not issue
 * to the signed-in user is discarded. It is the user and not the session: the
 * desktop app opens the consent page in the system browser, which comes back
 * here in another session of the same person.
 *
 * Errors land the person back in the chat with a message rather than on a bare
 * error page: they are mid-task, the connector simply is not connected, and
 * the interesting detail belongs in the log.
 *
 * A sign-in an app started ends instead on a small page of its own
 * (`routes/mcp/signed-in`), success or not: the browser it opened is not where
 * the user was chatting. That browser may not be signed in to Cerea at all, so
 * this route is open to a signed-out visitor: it then exchanges nothing, and
 * says to sign in (or, for the web's own flow, goes straight there). The way back
 * is kept in a cookie (`mcp/signedInPage.ts`) and the address carries only its id.
 */

import { base } from "#lib/utils/base.ts";
import { redirect, type RequestHandler } from "@sveltejs/kit";
import {
	completeAuthorization,
	OAuthUserMismatchError,
	oauthErrorFields,
} from "#lib/server/mcp/oauth.ts";
import { logger } from "#lib/server/logger.ts";
import { loginEnabled } from "#lib/server/auth.ts";
import { collections } from "#lib/server/database.ts";
import {
	APP_STATE_PREFIX,
	keepReturn,
	resumePath,
	signedInPage,
	takeReturn,
} from "#lib/server/mcp/signedInPage.ts";

/** Back into the app, saying how it went, without leaking detail to the URL. */
function back(
	next: string,
	outcome: "connected" | "failed",
	detail?: string,
	connectorId?: string
): never {
	const asked = new URL(next, "http://placeholder");
	// Dot segments can resolve to `//host`, which a browser reads as another server.
	const url = asked.pathname.startsWith("//") ? new URL(`${base}/`, asked) : asked;
	url.searchParams.set("mcp", outcome);
	if (detail) url.searchParams.set("mcpDetail", detail);
	// Which connector, so the browser can switch it on rather than leaving
	// somebody to find the toggle after approving a consent screen.
	if (connectorId) url.searchParams.set("mcpConnector", connectorId);
	throw redirect(303, `${url.pathname}${url.search}`);
}

/** The part of a callback's query that completing it, or saying why not, needs. */
const finishing = (query: URLSearchParams) =>
	`?${new URLSearchParams([...query].filter(([name]) => ["state", "code", "error", "iss"].includes(name)))}`;

export const GET: RequestHandler = async ({ url, locals, cookies }) => {
	const signedOut = !locals.user && loginEnabled;
	// Back from signing in: the callback's own query was kept meanwhile.
	const resume = url.searchParams.get("resume");
	const kept = resume && !signedOut ? takeReturn(cookies, resume) : undefined;
	const query = kept ? new URLSearchParams(kept) : url.searchParams;

	const state = query.get("state");
	const code = query.get("code");
	const denied = query.get("error");

	const forApp = (state ?? resume ?? "").startsWith(APP_STATE_PREFIX);
	const home = forApp ? signedInPage() : `${base}/`;
	// Read without spending the state, and absent once it is spent or expired.
	const pending = state
		? await collections.mcpOauthPending.findOne({ state }, { projection: { connectorId: 1 } })
		: null;
	// The page names the connector; the web's chat does not need it for a failure.
	const failed = forApp ? pending?.connectorId.toString() : undefined;

	if (signedOut) {
		// Declined is the whole story: signing in would change nothing.
		if (denied === "access_denied") back(signedInPage(), "failed", "declined");
		// Kept only for a sign-in that is waiting, and only what finishes it: anybody can send a
		// signed-out browser here.
		const id =
			resume ?? (state && pending ? keepReturn(cookies, state, finishing(query)) : undefined);
		const path = resumePath(id);
		if (forApp) {
			const page = new URLSearchParams({ mcp: "failed", mcpDetail: "no-session" });
			if (path) page.set("resume", id as string);
			redirect(303, `${signedInPage()}?${page}`);
		}
		redirect(303, path ? `${base}/login?${new URLSearchParams({ next: path })}` : `${base}/login`);
	}

	if (denied) {
		// The person said no, or the provider refused. Not an error of ours.
		logger.info({ error: denied }, "mcp_oauth_declined");
		back(home, "failed", denied === "access_denied" ? "declined" : denied, failed);
	}

	if (!state || !code) {
		back(home, "failed", "incomplete", failed);
	}

	if (!locals.user) {
		back(home, "failed", "no-session", failed);
	}

	try {
		const { next, connectorName, connectorId } = await completeAuthorization({
			state,
			code,
			userId: locals.user._id,
			sessionId: locals.sessionId,
		});
		logger.info({ connector: connectorName }, "mcp_oauth_callback_ok");
		back(next || home, "connected", undefined, connectorId);
	} catch (err) {
		// A `redirect` is thrown, so it must not be swallowed as a failure.
		if (err && typeof err === "object" && "status" in err && "location" in err) throw err;
		logger.warn(oauthErrorFields(err), "mcp_oauth_callback_failed");
		if (err instanceof OAuthUserMismatchError) back(home, "failed", "wrong-user", failed);
		back(home, "failed", "exchange", failed);
	}
};
