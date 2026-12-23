/** The hooks leave `/api` without a language: for what the web shows from an answer. */
import type { RequestEvent } from "@sveltejs/kit";
import { LOCALE_COOKIE } from "#lib/i18n/locale.ts";
import { resolveLocale } from "#lib/i18n/resolve.ts";
import { pseudoLocaleEnabled, savedLocaleFor } from "#lib/server/localeSettings.ts";
import { runWithLocale } from "#lib/server/requestLocale.ts";
import { isWebSession } from "./serialize/web.ts";

/** Runs `fn` in the saved language, else the client's. Work it starts keeps that language. */
export async function inUserLocale<T>(event: RequestEvent, fn: () => T): Promise<Awaited<T>> {
	const locale = resolveLocale({
		saved: await savedLocaleFor(event.locals),
		// The web's choice of language may be in its cookie alone.
		cookie: isWebSession(event.locals) ? event.cookies.get(LOCALE_COOKIE) : undefined,
		acceptLanguage: event.request.headers.get("accept-language"),
		pseudo: pseudoLocaleEnabled(),
	});
	return await runWithLocale(locale, event.url.origin, fn);
}
