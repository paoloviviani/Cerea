/**
 * Where a local connector's authorization server sends the browser back (ADR 0102,
 * PROTOCOL.md §10.5): `<origin><base>/api/v2/local-connectors/oauth/callback`.
 *
 * Needs a signed-in user, and the `state` must be one this person started (in any of their sessions: the desktop app finishes in the system browser), once,
 * within ten minutes, for a machine they still own (`localOauth.ts`). The code is handed to the
 * machine, which exchanges it and keeps the tokens; Cerea never sees one. Lands the person back
 * in the app with the outcome in the query, like a remote connector's callback. A sign-in that a
 * native app started ends on `/mcp/signed-in` instead, as a remote one does, and may resume there
 * after the user signs in to Cerea in that browser.
 */

import { json, redirect, type RequestHandler } from "@sveltejs/kit";
import { base } from "#lib/utils/base.ts";
import { ERROR_MESSAGES } from "#lib/stores/errors.ts";
import { logger } from "#lib/server/logger.ts";
import { localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { LocalOauthError, completeLocalSignIn, safeNext } from "#lib/server/mcp/localOauth.ts";
import { localConnectorId } from "#lib/server/mcp/localUrl.ts";
import { collections } from "#lib/server/database.ts";
import { loginEnabled } from "#lib/server/auth.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import {
	APP_STATE_PREFIX,
	keepReturn,
	resumePath,
	signedInPage,
	takeReturn,
} from "#lib/server/mcp/signedInPage.ts";

function back(
	next: string,
	outcome: "connected" | "failed",
	detail?: string,
	connectorId?: string
): never {
	const url = new URL(safeNext(next), "http://placeholder");
	url.searchParams.set("mcp", outcome);
	if (detail) url.searchParams.set("mcpDetail", detail);
	if (connectorId) url.searchParams.set("mcpConnector", connectorId);
	throw redirect(303, `${url.pathname}${url.search}`);
}

export const GET: RequestHandler = async ({ url, locals, cookies }) => {
	// Back from signing in to Cerea, for a flow an app started: the query was kept meanwhile.
	const resume = url.searchParams.get("resume");
	const kept = resume && locals.user ? takeReturn(cookies, resume) : undefined;
	const query = kept ? new URLSearchParams(kept) : url.searchParams;
	const state = query.get("state");
	const code = query.get("code");
	const denied = query.get("error");

	// Read without spending the state: an app's flow ends on its own page, not in the chat.
	const pending = state
		? await collections.localConnectorOauth.findOne(
				{ state },
				{ projection: { next: 1, deviceId: 1, server: 1 } }
			)
		: null;
	const forApp = pending?.next === signedInPage() || Boolean(resume?.startsWith(APP_STATE_PREFIX));
	const home = forApp ? signedInPage() : `${base}/resources?tab=mcp`;
	const signedOut = !locals.user && loginEnabled;
	// Signed out, only an app's flow is answered; any other is refused as the login wall would.
	if (signedOut && !forApp) return json({ error: ERROR_MESSAGES.authOnly }, { status: 401 });
	// Signed out, nobody has shown the flow is theirs: the address does not name the connector.
	const failed =
		forApp && pending && !signedOut
			? localConnectorId(pending.deviceId, pending.server)
			: undefined;

	if (!localConnectorsEnabled()) back(home, "failed", "disabled", failed);
	if (denied) {
		logger.info({ error: denied }, "mcp_local_oauth_declined");
		back(home, "failed", denied === "access_denied" ? "declined" : denied, failed);
	}
	if (signedOut) {
		// The system browser is not signed in to Cerea: keep what finishes the flow, and say so.
		const id =
			resume ??
			(state && code && pending
				? keepReturn(cookies, state, String(new URLSearchParams({ state, code })), { app: true })
				: undefined);
		const page = new URLSearchParams({ mcp: "failed", mcpDetail: "no-session" });
		if (id && resumePath(id)) page.set("resume", id);
		redirect(303, `${signedInPage()}?${page}`);
	}
	if (!state || !code) back(home, "failed", "incomplete", failed);
	if (!locals.sessionId || !locals.user) back(home, "failed", "no-session", failed);

	// Another user's flow is left for them; the app's page can say which it is.
	if (
		forApp &&
		pending &&
		!(await collections.localConnectorOauth.countDocuments(
			{ state, userId: await ownerFilterValue(locals.user._id) },
			{ limit: 1 }
		))
	) {
		back(home, "failed", "wrong-user", failed);
	}

	try {
		const done = await completeLocalSignIn({
			userId: locals.user._id,
			sessionId: locals.sessionId,
			state,
			code,
		});
		logger.info({ machine: done.machineName, server: done.server }, "mcp_local_oauth_callback_ok");
		back(done.next || home, "connected", undefined, done.connectorId);
	} catch (err) {
		// A `redirect` is thrown, so it must not be swallowed as a failure.
		if (err && typeof err === "object" && "status" in err && "location" in err) throw err;
		if (err instanceof LocalOauthError) {
			logger.warn({ detail: err.detail, message: err.message }, "mcp_local_oauth_callback_failed");
			back(home, "failed", err.detail, failed);
		}
		logger.warn({ err }, "mcp_local_oauth_callback_failed");
		back(home, "failed", "exchange", failed);
	}
};
