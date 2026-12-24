import { error, redirect } from "@sveltejs/kit";
import {
	clearLoginRetryCookie,
	hasLoginRetryCookie,
	sanitizeReturnPath,
	triggerOauthFlow,
} from "#lib/server/auth.ts";
import { logger } from "#lib/server/logger.ts";
import { isProviderUnreachable } from "#lib/server/oidcBackchannel.ts";
import { signInUncheckedResponse } from "#lib/server/sharing/signInUnchecked.ts";
import { base } from "#lib/utils/base.ts";

export async function GET(event) {
	const { url, locals, cookies } = event;
	// Sent here by a callback that could not sign anyone in (`resumeSignIn`).
	if (url.searchParams.get("resume") === "1") {
		if (locals.user) {
			clearLoginRetryCookie(cookies);
			redirect(302, sanitizeReturnPath(url.searchParams.get("next")) ?? `${base}/`);
		}
		// Only while the retry is recent: reloading this address later signs in afresh.
		if (url.searchParams.get("failed") === "1" && hasLoginRetryCookie(cookies)) {
			error(400, "Sign-in could not be completed. Open the app again to sign in.");
		}
	}
	try {
		return await triggerOauthFlow(event);
	} catch (err) {
		if (!isProviderUnreachable(err)) throw err;
		logger.error(
			{ err: String(err), cause: String((err as Error).cause) },
			"oidc_provider_unreachable"
		);
		// The link asks for this same address again, so a return path is kept.
		return signInUncheckedResponse(event, `${url.pathname}${url.search}`);
	}
}
