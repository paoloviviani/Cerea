import { redirect } from "@sveltejs/kit";
import { clearLoginRetryCookie, sanitizeReturnPath, triggerOauthFlow } from "#lib/server/auth.ts";
import { base } from "#lib/utils/base.ts";

export async function GET(event) {
	const { url, locals, cookies } = event;
	// Sent here by a callback whose code exchange failed: another request may have signed this
	// browser in meanwhile, and then there is nothing left to do.
	if (url.searchParams.get("resume") === "1" && locals.user) {
		clearLoginRetryCookie(cookies);
		redirect(302, sanitizeReturnPath(url.searchParams.get("next")) ?? `${base}/`);
	}
	return await triggerOauthFlow(event);
}
