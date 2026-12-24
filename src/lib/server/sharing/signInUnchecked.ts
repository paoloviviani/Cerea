/** The 503 page for a sign-in that cannot be checked, or started. */
import type { RequestEvent } from "@sveltejs/kit";
import { LOCALE_COOKIE } from "#lib/i18n/locale.ts";
import { resolveLocale } from "#lib/i18n/resolve.ts";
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
		}),
	});
}
