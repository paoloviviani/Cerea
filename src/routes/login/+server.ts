import { error, redirect } from "@sveltejs/kit";
import { clearLoginRetryCookie, sanitizeReturnPath, triggerOauthFlow } from "#lib/server/auth.ts";
import { base } from "#lib/utils/base.ts";

export async function GET(event) {
	const { url, locals, cookies } = event;
	// Sent here by a callback that could not sign anyone in (`resumeSignIn`).
	if (url.searchParams.get("resume") === "1") {
		if (locals.user) {
			clearLoginRetryCookie(cookies);
			redirect(302, sanitizeReturnPath(url.searchParams.get("next")) ?? `${base}/`);
		}
		if (url.searchParams.get("failed") === "1") {
			error(400, "Sign-in could not be completed. Open the app again to sign in.");
		}
	}
	return await triggerOauthFlow(event);
}
