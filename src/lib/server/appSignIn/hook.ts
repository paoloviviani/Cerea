/** What `hooks/handle.ts` does for app sign-in (ADR 0169). */
import type { Handle } from "@sveltejs/kit/hooks";
import type { RequestEvent } from "@sveltejs/kit";

import { base } from "#lib/utils/base.ts";
import { authenticateApp, invalidToken } from "./bearer.ts";

type HandleInput = Parameters<Handle>[0];
type Resolve = HandleInput["resolve"];

const OAUTH_ROUTES = new Set(["/api/v3/auth/token", "/api/v3/auth/revoke"]);
export const CONSENT_ROUTE = "/app-sign-in";

const APP_TOKEN = /cerea_[ar]t_/i;

export const isAppOAuthRoute = (routeId: string | null): boolean => OAUTH_ROUTES.has(routeId ?? "");

/** By the route that will answer; by the path only when none will. */
export function isApiV3(event: Pick<RequestEvent, "route" | "url">): boolean {
	return event.route.id
		? event.route.id.startsWith("/api/v3/")
		: event.url.pathname.startsWith(`${base}/api/v3/`);
}

/** An app token anywhere but under `/api/v3/` is refused, never ignored. */
export function refuseAppToken(event: RequestEvent): Response | null {
	if (isApiV3(event)) return null;
	const header = event.request.headers.get("authorization");
	return header && APP_TOKEN.test(header) ? invalidToken() : null;
}

/** The token and revocation endpoints: no session is looked up or made, no cookie is set. */
export async function handleAppOAuth(event: RequestEvent, resolve: Resolve): Promise<Response> {
	const response = await resolve(event);
	response.headers.set("Cache-Control", "no-store");
	return response;
}

/**
 * A bearer request under `/api/v3/`; null for every other request. It leaves the hook here, so the
 * caller passes what the normal path also does: `refuse` before the route, `finish` on its answer.
 */
export async function handleAppBearer(
	event: RequestEvent,
	resolve: Resolve,
	{ refuse, finish }: { refuse: () => Response | null; finish: (response: Response) => void }
): Promise<Response | null> {
	if (!isApiV3(event)) return null;
	const header = event.request.headers.get("authorization") ?? "";
	// An app token under another scheme is refused too: the cookie must not answer in its place.
	if (!/(^|,)\s*bearer(\s|$)/i.test(header) && !APP_TOKEN.test(header)) return null;
	const refused = (await authenticateApp(event)) ?? refuse();
	if (refused) return refused;
	const response = await resolve(event);
	finish(response);
	if (!response.headers.has("Cache-Control")) response.headers.set("Cache-Control", "no-store");
	return response;
}

/**
 * The consent page is never framed, whatever `ALLOW_IFRAME` says, never stored, and runs nothing of
 * a third party. `same-origin` rather than `no-referrer` on the page itself: under `no-referrer` a
 * browser sends `Origin: null` with the form, which the Origin check must refuse. Nothing leaves
 * this origin either way, and the redirect back to the app carries none.
 */
export function protectConsentPage(routeId: string | null, response: Response): void {
	if (routeId !== CONSENT_ROUTE) return;
	response.headers.set(
		"Content-Security-Policy",
		"frame-ancestors 'none'; script-src 'self' 'unsafe-inline'"
	);
	response.headers.set("X-Frame-Options", "DENY");
	// Whoever opened the window keeps no handle on it.
	response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
	response.headers.set("Cache-Control", "no-store");
	const leaving = response.status >= 300 && response.status < 400;
	response.headers.set("Referrer-Policy", leaving ? "no-referrer" : "same-origin");
}
