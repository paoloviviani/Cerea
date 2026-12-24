/** The 503 page for a sign-in that cannot be checked, or started, and the start that shows it. */
import type { RequestEvent } from "@sveltejs/kit";
import { LOCALE_COOKIE } from "#lib/i18n/locale.ts";
import { resolveLocale } from "#lib/i18n/resolve.ts";
import { triggerOauthFlow } from "#lib/server/auth.ts";
import { logger } from "#lib/server/logger.ts";
import { isProviderUnreachable } from "#lib/server/oidcBackchannel.ts";
import { pseudoLocaleEnabled } from "#lib/server/localeSettings.ts";
import { runWithLocale } from "#lib/server/requestLocale.ts";
import { publicHeaders, signInUncheckedPage } from "./pages.ts";

export function signInUncheckedResponse(event: RequestEvent, retryPath: string): Response {
	const locale = resolveLocale({
		cookie: event.cookies.get(LOCALE_COOKIE),
		acceptLanguage: event.request.headers.get("accept-language"),
		pseudo: pseudoLocaleEnabled(),
	});
	const { html, csp } = runWithLocale(locale, event.url.origin, () =>
		signInUncheckedPage(retryPath, locale)
	);
	return new Response(html, {
		status: 503,
		headers: publicHeaders({
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": csp,
			"Retry-After": "30",
		}),
	});
}

/** `triggerOauthFlow`, with `unreachable`'s answer when the identity provider cannot be reached. */
export async function startSignIn(
	event: RequestEvent,
	unreachable: () => Response
): Promise<Response> {
	try {
		return await triggerOauthFlow(event);
	} catch (err) {
		if (!isProviderUnreachable(err)) throw err;
		logger.error(
			{ err: String(err), cause: String((err as Error).cause) },
			"oidc_provider_unreachable"
		);
		return unreachable();
	}
}
