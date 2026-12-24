import type { Handle } from "@sveltejs/kit/hooks";
import { isRedirect, type RequestEvent } from "@sveltejs/kit";
import { touchAnonymousSettings } from "#lib/server/anonymousSettings.ts";
import { frameAncestorsPolicy } from "./frameAncestors";
import { localConnectorsEnabled } from "#lib/server/codeEnabled.ts";
import { browserEnabled } from "#lib/server/browser/settings.ts";
import { collections } from "#lib/server/database.ts";
import { base } from "#lib/utils/base.ts";
import { dev } from "$app/env";
import { authenticateRequest, loginEnabled, refreshSessionCookie } from "#lib/server/auth.ts";
import { ERROR_MESSAGES } from "#lib/stores/errors.ts";
import { addWeeks } from "date-fns";
import { logger } from "#lib/server/logger.ts";
import { isHostLocalhost } from "#lib/server/isURLLocal.ts";
import { runWithRequestContext, updateRequestContext } from "#lib/server/requestContext.ts";
import { config, ready } from "#lib/server/config.ts";
import { authTimeFresh } from "#lib/server/code/stepUp.ts";
import { paletteAttributesFor } from "#lib/server/paletteSettings.ts";
import { pseudoLocaleEnabled, savedLocaleFor } from "#lib/server/localeSettings.ts";
import { LOCALE_COOKIE } from "#lib/i18n/locale.ts";
import { resolveLocale } from "#lib/i18n/resolve.ts";
import { runWithLocale } from "#lib/server/requestLocale.ts";
import { safeRequestFields } from "./safeLogFields";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { handlePublicShare, isPublicShareRoute } from "#lib/server/sharing/publicHook.ts";
import { signInUncheckedResponse, startSignIn } from "#lib/server/sharing/signInUnchecked.ts";
import {
	handleDocumentServer,
	isDocumentServerRoute,
	loggablePath,
} from "#lib/server/euroOffice/hook.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { routeIdOf } from "#lib/api/v3/define.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { isPublicApiRequest } from "#lib/server/api/v3/paths.ts";
import { ApiProblem, problemResponse, toProblem } from "#lib/server/api/v3/problem.ts";

import { handleRunTools, RUN_TOOL_ROUTE } from "#lib/server/runTools/hook.ts";
import { handleTransfer, isTransferRoute } from "#lib/server/transfer/hook.ts";
import {
	handleAppBearer,
	handleAppOAuth,
	isApiV3,
	isAppOAuthRoute,
	protectConsentPage,
	refuseAppToken,
} from "#lib/server/appSignIn/hook.ts";

type HandleInput = Parameters<Handle>[0];

function getClientAddressSafe(event: RequestEvent): string | undefined {
	try {
		return event.getClientAddress();
	} catch {
		return undefined;
	}
}

/**
 * Routes under /admin that a *program* calls, with a static shared secret.
 *
 * Enumerated rather than matched by prefix because /admin now also holds an
 * administration UI for people, and the two need opposite credentials: a
 * secret in a header for the cron job, a signed-in session for the human.
 */
const MACHINE_ADMIN_ROUTES = new Set(["/admin/stats/compute"]);
const MACHINE_ADMIN_PATHS = ["/admin/stats/compute"];

/**
 * Routes anyone may fetch with no session: galopin's binaries and installer
 * (`/galopin/[file]`), fetched by `curl` on a machine that has never signed
 * in; what the browser extension needs to sign in
 * (`/api/v2/browser-extension/config`), read before it has; and the web app manifest (`/manifest.webmanifest`), which an install
 * prompt — and the analyzers that score one — resolves without a session,
 * exactly as the static manifest file it replaced was served. Matched by
 * route id, not path prefix, so nothing else that happens to live under the
 * path inherits the exemption; the galopin route itself serves only a fixed
 * allowlist of names (`galopinDist.ts`).
 */
const PUBLIC_ROUTES = new Set([
	"/galopin/[file]",
	"/manifest.webmanifest",
	"/api/v2/browser-extension/config",
	// An app's sign-in to a connector ends in a browser that may not be signed in: these say so.
	"/mcp/callback",
	"/mcp/signed-in",
]);

/**
 * The gateway's own service-to-service calls (ADR 0093 §9.3): a static
 * bearer (`CHAT_ERASURE_TOKEN`), compared in constant time by the route
 * itself (`internalAuth.ts`'s `assertInternalRequest`), never a signed-in
 * session — so, like `MACHINE_ADMIN_ROUTES`, exempted from the browser
 * login wall rather than widened to fit it. Matched by route id: nothing
 * else under `/internal/*` inherits this by accident.
 */
/**
 * The three calls a cloud environment's galopin makes (ADR 0130): the one-time enrolment, the
 * OAuth-shaped token grant and its revocation. They carry no session; each authenticates by the
 * secret in its own body (a one-time code, the environment's credential), so they are exempt from
 * the login wall like the gateway's service calls.
 */
const CLOUD_ENV_ROUTES = new Set([
	"/api/v2/code/cloud/enrol",
	"/api/v2/code/cloud/token",
	"/api/v2/code/cloud/revoke",
]);

/**
 * Of those, the two that speak OAuth (RFC 6749 §4.1.3, RFC 7009) take form-encoded bodies. No cookie
 * and no ambient credential rides these requests, so the cross-site form check, which exists to
 * stop a browser spending a signed-in session, has nothing to protect on them.
 */
const OAUTH_FORM_ROUTES = new Set(["/api/v2/code/cloud/token", "/api/v2/code/cloud/revoke"]);

const UPLOAD_ROUTES = new Set(["/api/v3/uploads", "/api/v3/uploads/[id]"]);

const INTERNAL_SERVICE_ROUTES = new Set([
	"/internal/erasure",
	"/internal/erasure/preview",
	...CLOUD_ENV_ROUTES,
]);

/**
 * The login wall's allow-list: every route a signed-out visitor may GET when a
 * sign-in is configured. Everything else is refused with 401 (pages the wall
 * does not redirect, and every /api route) — deny by default, so a route added
 * later is private until somebody decides, here, that it is not.
 *
 * Matched by route id (`event.route.id`), never by path prefix, so nothing that
 * happens to live under a listed path inherits the entry. The list is the set of
 * requests the signed-out landing page and the sign-in redirect actually
 * make; `hooks/loginWall.spec.ts` walks the route tree and fails on a
 * route that is neither listed here nor refused, and on an entry naming no route.
 *
 * `/login`, `/login/callback`, `/logout`, the machine admin endpoints and the
 * gateway's service routes are exempt from the wall for every method and are
 * handled below, not listed.
 */
/**
 * What a request body may weigh. The server's `BODY_SIZE_LIMIT` is 100 MB so a
 * 30 MB attachment (binary multipart, plus its overhead) fits with room for
 * several files in one request, but only the routes that take attachments
 * need that: the conversation POST, a PDF viewer save, dictation, the /code
 * attachment upload and a project's documents. Every other route (skills, code-execution outputs,
 * the gateway proxy, JSON) keeps the old 15 MB. A request without a
 * Content-Length is left to `BODY_SIZE_LIMIT`, which stops it at 100 MB.
 */
export const DEFAULT_BODY_LIMIT_BYTES = 15 * 1024 * 1024;

export function bodyTooLarge(options: {
	method: string;
	pathname: string;
	contentLength: string | null;
	base?: string;
}): boolean {
	if (["GET", "HEAD", "OPTIONS"].includes(options.method)) return false;
	const length = Number(options.contentLength);
	if (!options.contentLength || !Number.isFinite(length)) return false;
	if (length <= DEFAULT_BODY_LIMIT_BYTES) return false;
	const base = options.base ?? "";
	const rest = options.pathname.startsWith(base) ? options.pathname.slice(base.length) : "";
	const parts = rest.split("/").filter(Boolean);
	const uploadRoute =
		(options.method === "POST" && parts.length === 2 && parts[0] === "conversation") ||
		rest === "/api/transcribe" ||
		(options.method === "PATCH" && /^\/api\/v3\/uploads\/[^/]+$/.test(rest)) ||
		rest === "/api/v3/transcriptions" ||
		(options.method === "POST" &&
			parts.length === 3 &&
			parts[0] === "conversation" &&
			parts[2] === "pdf-edit") ||
		(options.method === "POST" &&
			parts.length === 5 &&
			parts[0] === "api" &&
			parts[1] === "v2" &&
			parts[2] === "code" &&
			parts[3] === "attachments") ||
		(options.method === "POST" &&
			parts.length === 5 &&
			parts[0] === "api" &&
			parts[1] === "v2" &&
			parts[2] === "projects" &&
			parts[4] === "documents");
	return !uploadRoute;
}

export const SIGNED_OUT_GET_ROUTES: ReadonlyMap<string, string> = new Map([
	// Pages and page-like endpoints.
	["/", "landing page: renders the sign-in prompt and starts the sign-in redirect"],
	["/mcp/callback", "exchanges nothing when signed out: sends the browser to sign in"],
	["/mcp/signed-in", "where an app's connector sign-in ends: says to sign in"],
	[
		"/api/v2/local-connectors/oauth/callback",
		"an app's sign-in to a computer's connector: exchanges nothing when signed out, and answers 401 for any other",
	],
	["/healthcheck", "liveness probe for the orchestrator and the e2e harness"],
	["/manifest.webmanifest", "web app manifest, resolved by install prompts without a session"],
	[
		"/galopin/[file]",
		"galopin binaries and installer, fetched by curl on a machine that never signed in",
	],
	[
		"/.well-known/oauth-cimd",
		"OAuth client-ID metadata document, fetched by the identity provider",
	],
	["/s/[token]", "public artifact link: answered before the wall, by the share handler (ADR 0120)"],
	["/s/[token]/doc", "public artifact link: the sandboxed document, same handler"],
	["/s/[token]/file/[...name]", "public artifact link: the snapshot's download, same handler"],
	["/models/[...model]", "linkable model page"],
	["/models/[...model]/thumbnail.png", "social preview image of a model page"],
	// What the root layout load fetches before anyone is signed in.
	[
		"/api/v2/browser-extension/config",
		"how to sign in, read by the browser extension before it has a token",
	],
	["/api/v2/public-config", "root layout: deployment's public settings"],
	["/api/v2/feature-flags", "root layout: tells the page whether login is enabled"],
	["/api/v2/user", "root layout: null when signed out, which is how the page knows"],
	["/api/v2/user/settings", "root layout: defaults for a session with no account"],
	["/api/v2/models", "root layout: model catalogue the landing page renders"],
	["/api/v2/conversations", "root layout: sidebar list, empty for a session with no account"],
	["/api/v2/code/status", "answers {signedIn:false}, which drives the redirect to sign-in"],
	// The public API: only the entries whose access is public (ADR 0169).
	...ENDPOINTS.filter((entry) => entry.access === "public" && entry.method === "GET").map(
		(entry) => [routeIdOf(entry), `public API: ${entry.summary}`] as const
	),
]);

/** Public API writes a signed-out client may send, as `METHOD route-id`. */
export const SIGNED_OUT_API_WRITES: ReadonlySet<string> = new Set(
	ENDPOINTS.filter((entry) => entry.access === "public" && entry.method !== "GET").map(
		(entry) => `${entry.method} ${routeIdOf(entry)}`
	)
);

/** How the public API words the answers this hook gives itself. */
const API_HOOK_CODES: Record<number, ErrorCode> = {
	401: "unauthenticated",
	403: "forbidden_origin",
	413: "body_too_large",
	415: "unsupported_media_type",
	503: "gateway_unavailable",
};

/**
 * The /code stale-session guard. Everything under `/api/v2/code/` needs a
 * sign-in within the last 7 days (`stepUp.ts`), EXCEPT `/status`, which tells
 * the page whether it has one. Deny-by-default by path prefix, so a route added
 * under the prefix later is protected without anyone remembering to: the
 * answer is `401 {code:"reauth_required"}`, the shape the terminal ticket
 * already uses and `codeApi` already reads.
 *
 * It is a property of the *session*: the check reads the `authTime` that
 * `authenticateRequest` already loaded with it, and a missing `authTime` is
 * stale. A request with no signed-in user is not this guard's to answer — it
 * has no sign-in to be old — and every route under the prefix refuses it
 * itself (`requireCodeAgents`).
 *
 * What it does not see: the machine link (`/api/v2/code/machine`) is a raw
 * WebSocket upgrade that never reaches this hook, and is unaffected by design;
 * the terminal socket is an upgrade too, so it re-checks freshness itself
 * (`terminalServer.ts`). An open event stream ends itself at `authTime + 7d`
 * (`agents/[id]/stream`), because a stream opened while fresh outlives the
 * request this guard looked at.
 */
const CODE_API_PREFIX = `${base}/api/v2/code`;
const CODE_API_OPEN_PATHS = new Set([`${CODE_API_PREFIX}/status`]);

function isReadMethod(method: string): boolean {
	return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

export function isCodeApiPath(pathname: string): boolean {
	return pathname === CODE_API_PREFIX || pathname.startsWith(`${CODE_API_PREFIX}/`);
}

export function codeReauthResponse(): Response {
	return superjsonResponse(
		{ code: "reauth_required", message: "Your sign-in is older than 7 days. Sign in again." },
		{ status: 401, headers: { "Cache-Control": "no-store" } }
	);
}

function contentTypeOf(event: RequestEvent): string {
	return event.request.headers.get("content-type")?.split(";")[0] ?? "";
}

/**
 * Why this request's body is refused by its type, or null.
 *
 * Every /api body must say what it is. The Origin check in the hook only looks at the *native form*
 * content types a <form> can produce; a cross-site `fetch(url, { mode: "no-cors", body: new
 * Blob([json]) })` needs no preflight and — because a typeless Blob gets no Content-Type header at
 * all — carries neither an Origin header the hook demands nor a content-type it recognises, and
 * would sail through with the cookie attached. A request with an actual body has to name a type
 * this app understands.
 */
function unsupportedBody(event: RequestEvent): string | null {
	// Routes with their own raw-body contract (checked against their own
	// allow-list downstream) are named here rather than widening the
	// types accepted everywhere: `/api/transcribe` takes the recorded
	// clip's own MIME type (audio/webm, audio/wav, ...), never JSON or a
	// form.
	const RAW_BODY_API_PATHS = new Set([`${base}/api/transcribe`]);

	// The old route's upload chunk, still sent by pages open during an upgrade
	// is raw bytes sent as `application/octet-stream`. That type is not
	// CORS-safelisted, so a cross-site page cannot send it without a
	// preflight, which this app never grants: the CSRF property the gate
	// protects is kept. It is accepted on this one path only, and a
	// typeless body (which no-cors can send) is still refused there.
	const isUploadChunkPath = new RegExp(
		`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/v2/code/v1/workspaces/[A-Za-z0-9_.:~%-]+/files/upload/chunk$`
	).test(event.url.pathname);

	if (
		event.url.pathname.startsWith(`${base}/api/`) &&
		!["GET", "HEAD", "OPTIONS"].includes(event.request.method) &&
		!RAW_BODY_API_PATHS.has(event.url.pathname)
	) {
		const contentLength = event.request.headers.get("content-length");
		const hasBody =
			(contentLength !== null && contentLength !== "0") ||
			event.request.headers.get("transfer-encoding") !== null;

		if (hasBody) {
			const type = contentTypeOf(event).toLowerCase();
			const allowed =
				type === "application/json" ||
				type === "multipart/form-data" ||
				(OAUTH_FORM_ROUTES.has(event.route.id ?? "") &&
					type === "application/x-www-form-urlencoded") ||
				(isUploadChunkPath &&
					event.request.method === "POST" &&
					type === "application/octet-stream") ||
				// tus's bytes (`/api/v3/uploads`): not CORS-safelisted either, so as safe as above.
				(event.route.id === "/api/v3/uploads/[id]" &&
					event.request.method === "PATCH" &&
					type === "application/offset+octet-stream") ||
				// A piece of a file for a computer (`/api/v3/workspaces/uploads`): raw bytes, likewise.
				(event.route.id === "/api/v3/workspaces/uploads" &&
					event.request.method === "PATCH" &&
					type === "application/octet-stream");
			if (!allowed) {
				return "Unsupported Media Type: /api requests with a body need Content-Type: application/json (or multipart/form-data for uploads)";
			}
		}
	}
	return null;
}

/** What every answer of a signed-in request gets, however it signed in. */
function secureResponse(event: RequestEvent, response: Response): void {
	// Add CSP header to control iframe embedding
	// Only this origin may frame the app unless ALLOW_IFRAME=true, plus the browser
	// extension where it can connect (ADR 0149).
	const frameAncestors = frameAncestorsPolicy(
		appConfig.ALLOW_IFRAME,
		localConnectorsEnabled() && browserEnabled()
	);
	if (frameAncestors) {
		response.headers.append("Content-Security-Policy", frameAncestors);
	}

	// A connector sign-in's addresses carry what finishes it: never handed on as a referrer.
	if (
		event.route.id === "/mcp/callback" ||
		event.route.id === "/mcp/signed-in" ||
		event.route.id === "/api/v2/local-connectors/oauth/callback"
	) {
		response.headers.set("Referrer-Policy", "no-referrer");
	}

	if (event.url.pathname.startsWith(`${base}/api/`)) {
		// Account-scoped JSON (minted keys, one-time passwords and tickets pass through
		// here) must not be stored by a shared cache or the browser's history. A route
		// that set its own Cache-Control keeps it.
		if (
			!response.headers.has("Cache-Control") &&
			(response.headers.get("content-type") ?? "").includes("json")
		) {
			response.headers.set("Cache-Control", "no-store");
		}
	}
}

export async function handleRequest(input: HandleInput): Promise<Response> {
	// Generate a unique request ID for this request
	const requestId = crypto.randomUUID();
	try {
		return await handleInContext(input, requestId);
	} catch (thrown) {
		// The public API answers a failure of the hook itself in its own shape too.
		const { url, route } = input.event;
		if (!isPublicApiRequest(url.pathname, route.id) || isRedirect(thrown)) throw thrown;
		return runWithRequestContext(() => problemResponse(toProblem(thrown)), { requestId });
	}
}

async function handleInContext(
	{ event, resolve }: HandleInput,
	requestId: string
): Promise<Response> {
	// Run the entire request handling within the request context
	return runWithRequestContext(
		async () => {
			await ready.then(() => {
				config.checkForUpdates().catch((err) => {
					logger.warn({ err }, "Could not check for configuration changes");
				});
			});

			logger.debug(
				{
					...safeRequestFields(event),
					method: event.request.method,
				},
				"Request received"
			);

			// App tokens (ADR 0169) are good under /api/v3 and refused everywhere else, before any
			// handler or cookie is looked at. The token and revoke endpoints take no cookie at all.
			const refused = refuseAppToken(event);
			if (refused) return refused;
			if (isAppOAuthRoute(event.route.id)) {
				return handleAppOAuth(event, resolve);
			}
			if (
				isApiV3(event) &&
				bodyTooLarge({
					method: event.request.method,
					pathname: event.url.pathname,
					contentLength: event.request.headers.get("content-length"),
					base,
				})
			) {
				return problemResponse(new ApiProblem("body_too_large"));
			}
			const bearer = await handleAppBearer(event, resolve, {
				refuse: () => {
					const why = unsupportedBody(event);
					return why ? problemResponse(new ApiProblem("unsupported_media_type", why)) : null;
				},
				finish: (response) => {
					updateRequestContext({ statusCode: response.status });
					secureResponse(event, response);
					logger.info("Request completed");
				},
			});
			if (bearer) return bearer;

			// Public artifact links (ADR 0120) have their own, cookie-free path: before
			// any session is looked up or created, and before the login wall.
			if (isPublicShareRoute(event.route.id)) {
				return handlePublicShare(event, resolve);
			}

			// The Office editor server's two calls (a file version, a save report): no session, no
			// cookie either way, before the login wall. Each checks its own signed link and the server's JWT.
			if (isDocumentServerRoute(event.route.id)) {
				return handleDocumentServer(event, resolve);
			}

			// The transfer endpoint (ADR 0152): a machine with a ticket, no session, before the wall.
			if (isTransferRoute(event.route.id)) {
				return handleTransfer(event, resolve);
			}
			if (event.route.id === RUN_TOOL_ROUTE) {
				return handleRunTools(event, resolve);
			}

			// The public API answers every error in one shape (ADR 0169, section 10).
			const isV3 = isPublicApiRequest(event.url.pathname, event.route.id);

			function errorResponse(status: number, message: string) {
				if (isV3) {
					return problemResponse(new ApiProblem(API_HOOK_CODES[status] ?? "internal", message));
				}
				const sendJson =
					event.request.headers.get("accept")?.includes("application/json") ||
					event.request.headers.get("content-type")?.includes("application/json");
				return new Response(sendJson ? JSON.stringify({ error: message }) : message, {
					status,
					headers: {
						"content-type": sendJson ? "application/json" : "text/plain",
					},
				});
			}

			// The two *machine* endpoints under /admin, and only those. This used
			// to catch every route beginning /admin, which was right while /admin
			// meant nothing but those two: a static shared secret is the correct
			// credential for a cron job hitting an export.
			//
			// It is the wrong credential for a person, and since ADR 0062 there is
			// an administration UI under here. A browser cannot put a bearer token
			// on a navigation, so the old rule made the page unreachable — and
			// widening the secret to cover it would have meant one shared password
			// standing in for "is this person an administrator", which is a worse
			// answer than the session already in hand. The UI is gated by the
			// signed-in user, and by the gateway refusing anyone who is not one.
			if (MACHINE_ADMIN_ROUTES.has(event.route.id ?? "")) {
				const ADMIN_SECRET = appConfig.ADMIN_API_SECRET;

				if (!ADMIN_SECRET) {
					return errorResponse(500, "Admin API is not configured");
				}

				if (event.request.headers.get("Authorization") !== `Bearer ${ADMIN_SECRET}`) {
					return errorResponse(401, "Unauthorized");
				}
			}

			// The machine link (`/api/v2/code/machine`) never reaches here at
			// all — it is a raw WebSocket upgrade, intercepted on the
			// underlying http.Server before SvelteKit's request handling ever
			// sees it (`server.js`, `machineServer.ts`). No exemption needed.
			const auth = await authenticateRequest(event.cookies, event.url);

			event.locals.sessionId = auth.sessionId;
			// No verdict on an expired sign-in: signing in and out still work, as do the probe and the
			// discovery documents; nothing else is served.
			if (
				auth.unverified &&
				!event.url.pathname.startsWith(`${base}/healthcheck`) &&
				!event.url.pathname.startsWith(`${base}/login`) &&
				event.url.pathname !== `${base}/logout` &&
				!event.url.pathname.startsWith(`${base}/.well-known/`)
			) {
				const message = "Your sign-in cannot be checked right now. Try again shortly.";
				const headers = { "retry-after": "30" };
				if (isV3) return problemResponse(new ApiProblem("unavailable", message, { headers }));
				// A browser loading a page gets one with the way on.
				const response = event.request.headers.get("accept")?.includes("text/html")
					? signInUncheckedResponse(event, `${base}/login`)
					: errorResponse(503, message);
				response.headers.set("retry-after", headers["retry-after"]);
				return response;
			}
			// A visitor on a deployment with no sign-in keeps their settings row while they keep
			// coming back (its TTL counts from `updatedAt`); best-effort, once a day.
			if (!loginEnabled && !auth.user && event.cookies.get(appConfig.COOKIE_NAME)) {
				void touchAnonymousSettings(auth.sessionId).catch(() => undefined);
			}

			// A browser loading a page gets one whose link comes back to what was asked for.
			const signInUnreachable = () => {
				if (!event.request.headers.get("accept")?.includes("text/html")) {
					const response = errorResponse(503, "Sign-in is not available right now.");
					response.headers.set("retry-after", "30");
					return response;
				}
				const next = encodeURIComponent(`${event.url.pathname}${event.url.search}`);
				return signInUncheckedResponse(event, `${base}/login?next=${next}`);
			};

			if (
				loginEnabled &&
				!auth.user &&
				!event.url.pathname.startsWith(`${base}/.well-known/`) &&
				!PUBLIC_ROUTES.has(event.route.id ?? "") &&
				!INTERNAL_SERVICE_ROUTES.has(event.route.id ?? "")
			) {
				if (appConfig.AUTOMATIC_LOGIN) {
					// AUTOMATIC_LOGIN: always redirect to OAuth flow (unless already on login or healthcheck pages)
					if (
						!event.url.pathname.startsWith(`${base}/login`) &&
						!event.url.pathname.startsWith(`${base}/healthcheck`) &&
						// Signing out must reach the logout route even when this
						// session is already gone: intercepted here instead, the
						// browser is silently re-authenticated by the provider's
						// still-live SSO session and Sign out does nothing at all.
						event.url.pathname !== `${base}/logout` &&
						// The API answers for itself with a 401. Redirected here
						// instead, a signed-out `fetch` follows it to the provider
						// and back as HTML, and every caller that checked
						// `response.ok` now dies on a JSON parse. The non-automatic
						// branch below has always exempted `/api`; this one agreeing
						// is the fix, not the exception.
						!event.url.pathname.startsWith(`${base}/api`)
					) {
						// To get the same CSRF token after callback
						refreshSessionCookie(event.cookies, auth.secretSessionId);
						return await startSignIn(event, signInUnreachable);
					}
				} else {
					// Redirect to OAuth flow unless on the authorized pages (home, login, healthcheck, model pages)
					if (
						event.url.pathname !== `${base}/` &&
						event.url.pathname !== `${base}` &&
						!event.url.pathname.startsWith(`${base}/login`) &&
						!event.url.pathname.startsWith(`${base}/login/callback`) &&
						!event.url.pathname.startsWith(`${base}/healthcheck`) &&
						// Same reason as the AUTOMATIC_LOGIN branch above: a logout
						// the wall intercepts becomes a login, and the sign-out the
						// person asked for never happens.
						event.url.pathname !== `${base}/logout` &&
						!event.url.pathname.startsWith(`${base}/models/`) &&
						!event.url.pathname.startsWith(`${base}/api`)
					) {
						refreshSessionCookie(event.cookies, auth.secretSessionId);
						return startSignIn(event, signInUnreachable);
					}
				}
			}

			event.locals.user = auth.user || undefined;
			event.locals.token = auth.token;
			event.locals.authTime = auth.authTime;
			event.locals.webSession = Boolean(auth.user) || !loginEnabled;

			if (
				auth.user &&
				isCodeApiPath(event.url.pathname) &&
				!CODE_API_OPEN_PATHS.has(event.url.pathname) &&
				!authTimeFresh(auth.authTime)
			) {
				return codeReauthResponse();
			}

			// Update request context with user after authentication
			if (auth.user?.username) {
				updateRequestContext({ user: auth.user.username });
			}

			// ADR 0093 §4.4: `auth.isAdmin` already folds in the gateway's answer
			// (`gatewaySessionCheck`'s `is_admin`) and the admin-token fallback —
			// this used to recompute from `event.locals.user?.isAdmin` instead,
			// which is always `false` on a gateway preset
			// (`updateUser.ts`'s login callback never sets it, by design: the
			// gateway decides), so the gateway's admin grant never reached this
			// app. Pre-existing, fixed here because it is this section's own
			// wiring; flagged in the worker's report.
			event.locals.isAdmin = auth.isAdmin;

			// The gateway has been unreachable for more than five minutes
			// straight for this session (`gatewaySessionCheck`'s `unavailable`).
			// Answering normally would mean guessing whether the account is
			// still active or still admin; 503 says plainly that verification
			// failed. The session is not deleted — it resumes on its own once
			// the gateway answers again — so login/logout/healthcheck still
			// need to go through.
			if (
				auth.gatewayUnavailable &&
				!event.url.pathname.startsWith(`${base}/healthcheck`) &&
				!event.url.pathname.startsWith(`${base}/login`) &&
				event.url.pathname !== `${base}/logout` &&
				!event.url.pathname.startsWith(`${base}/.well-known/`)
			) {
				return errorResponse(503, "can't verify your account; the gateway is unreachable");
			}

			if (
				bodyTooLarge({
					method: event.request.method,
					pathname: event.url.pathname,
					contentLength: event.request.headers.get("content-length"),
					base,
				})
			) {
				return errorResponse(413, "The request is too large: up to 15 MB here.");
			}

			// CSRF protection
			const requestContentType = contentTypeOf(event);
			/** https://developer.mozilla.org/en-US/docs/Web/HTML/Element/form#attr-enctype */
			const nativeFormContentTypes = [
				"multipart/form-data",
				"application/x-www-form-urlencoded",
				"text/plain",
			];

			const isOwnOrigin = (origin: string) =>
				URL.canParse(origin) &&
				[
					new URL(event.request.url).host,
					...(appConfig.PUBLIC_ORIGIN ? [new URL(appConfig.PUBLIC_ORIGIN).host] : []),
				].includes(new URL(origin).host);

			// Under /api/v3 a write that names another origin is refused, whatever its body, and so is
			// an upload's HEAD. An app's token is answered before this and may send any origin.
			const origin = event.request.headers.get("origin");
			const routeId = event.route.id ?? "";
			const checksOrigin = UPLOAD_ROUTES.has(routeId)
				? !["GET", "OPTIONS"].includes(event.request.method)
				: routeId.startsWith("/api/v3/") && !isReadMethod(event.request.method);
			if (checksOrigin && origin !== null && !isOwnOrigin(origin)) {
				return errorResponse(403, "Requests from another origin are refused");
			}

			if (event.request.method === "POST" && !OAUTH_FORM_ROUTES.has(event.route.id ?? "")) {
				if (nativeFormContentTypes.includes(requestContentType)) {
					if (!origin) {
						return errorResponse(403, "Non-JSON form requests need to have an origin");
					}

					if (!isOwnOrigin(origin)) {
						return errorResponse(403, "Invalid referer for POST request");
					}
				}
			}

			const unsupported = unsupportedBody(event);
			if (unsupported) return errorResponse(415, unsupported);

			if (
				!isReadMethod(event.request.method) ||
				(event.url.pathname.startsWith(`${base}/login`) &&
					!event.url.pathname.startsWith(`${base}/login/callback`))
			) {
				// A write or a sign-in keeps the web's session, and gives a visitor theirs. An app's
				// token never gets here. The callback sets its own cookie when it signs someone in, and
				// nothing otherwise: a repeated callback still carries the old session, and sending that
				// back would sign out the browser the first one just signed in.
				refreshSessionCookie(event.cookies, auth.secretSessionId);

				await collections.sessions.updateOne(
					{ sessionId: auth.sessionId },
					{ $set: { updatedAt: new Date(), expiresAt: addWeeks(new Date(), 2) } }
				);
			}

			if (
				loginEnabled &&
				!event.locals.user &&
				!event.url.pathname.startsWith(`${base}/login`) &&
				// The admin machine endpoints only, not the whole /admin tree:
				// they authenticate with a static secret and carry no session,
				// so the login wall would refuse the cron job that is entitled
				// to them. The administration UI under /admin is deliberately
				// *not* exempt — it is a person, and a person has to be signed
				// in. (The machine link has no such exemption to carry here: it
				// never reaches this hook at all, see `isApi` above.)
				!MACHINE_ADMIN_PATHS.some((path) => event.url.pathname.startsWith(`${base}${path}`)) &&
				!INTERNAL_SERVICE_ROUTES.has(event.route.id ?? "") &&
				!SIGNED_OUT_API_WRITES.has(`${event.request.method} ${event.route.id}`) &&
				// And `/logout` answers for itself: refusing a 401 to a session
				// that is already gone is refusing to clean up after it.
				event.url.pathname !== `${base}/logout` &&
				// Deny by default. A read is let through only when its route is
				// on the allow-list; every write needs a signed-in user. (Writes
				// under `/settings` used to be exempt, which let a signed-out
				// client mint unbounded settings documents: audit M2.)
				(isReadMethod(event.request.method)
					? !SIGNED_OUT_GET_ROUTES.has(event.route.id ?? "")
					: true)
			) {
				// An /api caller always gets JSON, whatever Accept it sent: the
				// wall now answers reads too, and a bare fetch has no Accept.
				if (!isV3 && event.url.pathname.startsWith(`${base}/api/`)) {
					return new Response(JSON.stringify({ error: ERROR_MESSAGES.authOnly }), {
						status: 401,
						headers: { "content-type": "application/json" },
					});
				}
				return errorResponse(401, ERROR_MESSAGES.authOnly);
			}

			// The language of this request (`#lib/i18n/resolve.ts`): the saved choice,
			// the cookie, Accept-Language, English. Decided once, here, and then
			// everything below (the render, the <html lang>, the layout data that
			// hands it to the browser) reads this one answer. The API is not
			// rendered text, so it does not pay for the settings lookup.
			const isApi = event.url.pathname.startsWith(`${base}/api/`);
			const locale = isApi
				? undefined
				: resolveLocale({
						saved: await savedLocaleFor(event.locals),
						cookie: event.cookies.get(LOCALE_COOKIE),
						acceptLanguage: event.request.headers.get("accept-language"),
						pseudo: pseudoLocaleEnabled(),
					});
			event.locals.locale = locale;

			let replaced = false;

			// Paraglide's own request context: `getLocale()` (and so every message)
			// answers with this request's locale for the whole render, however many
			// requests are in flight (`runWithLocale`).
			const renderPage = () =>
				resolve(event, {
					transformPageChunk: async (chunk) => {
						let html = chunk.html;

						// <html lang>: in the first chunk, so a screen reader and the
						// browser's hyphenation know the language before the first paint.
						if (html.includes("%lang%")) {
							html = html.replace("%lang%", locale ?? "en");
						}

						// The person's palette goes on <html> in the first chunk, so the
						// first paint is already right. Looked up here, not earlier, so that
						// only requests that render a page pay for it.
						if (html.includes("%paletteAttrs%")) {
							html = html.replace("%paletteAttrs%", await paletteAttributesFor(event.locals));
						}

						// For some reason, Sveltekit doesn't let us load env variables from .env in the app.html template
						if (replaced || !html.includes("%gaId%")) {
							return html;
						}
						replaced = true;

						return html.replace("%gaId%", appConfig.PUBLIC_GOOGLE_ANALYTICS_ID);
					},
					filterSerializedResponseHeaders: (header) => {
						return header.includes("content-type");
					},
				});

			const response = locale
				? await runWithLocale(locale, event.url.origin, renderPage)
				: await renderPage();

			// The page depends on the language the request asked for.
			if (locale) response.headers.append("Vary", "Accept-Language");

			// Update request context with status code
			updateRequestContext({ statusCode: response.status });

			secureResponse(event, response);

			if (
				event.url.pathname.startsWith(`${base}/login/callback`) ||
				event.url.pathname.startsWith(`${base}/login`)
			) {
				response.headers.append("Cache-Control", "no-store");
			}

			protectConsentPage(event.route.id, response);

			// No cross-origin permission for the public API, localhost included (ADR 0169).
			if (!isV3 && event.url.pathname.startsWith(`${base}/api/`)) {
				// get origin from the request
				const requestOrigin = event.request.headers.get("origin");

				// get origin from the config if its defined
				let allowedOrigin = appConfig.PUBLIC_ORIGIN
					? new URL(appConfig.PUBLIC_ORIGIN).origin
					: undefined;

				if (
					dev || // if we're in dev mode
					!requestOrigin || // or the origin is null (SSR)
					isHostLocalhost(new URL(requestOrigin).hostname) // or the origin is localhost
				) {
					allowedOrigin = "*"; // allow all origins
				} else if (allowedOrigin === requestOrigin) {
					allowedOrigin = requestOrigin; // echo back the caller
				}

				// The public API gives no cross-origin permission, not even to localhost (ADR 0169).
				if (allowedOrigin && !isApiV3(event)) {
					response.headers.set("Access-Control-Allow-Origin", allowedOrigin);
					response.headers.set(
						"Access-Control-Allow-Methods",
						"GET, POST, PUT, PATCH, DELETE, OPTIONS"
					);
					response.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
				}
			}

			logger.info("Request completed");

			return response;
		},
		// A Document Server link carries a signed token in its path: logged as the route instead.
		{
			requestId,
			url: loggablePath(event),
			origin: event.url.origin,
			ip: getClientAddressSafe(event),
		}
	);
}
