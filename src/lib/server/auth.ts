import type { ObjectId } from "mongodb";
import { userIdOfOwner, withUsableFormerIds } from "#lib/server/identity/personKey.ts";
import {
	Configuration,
	ClientSecretPost,
	allowInsecureRequests,
	authorizationCodeGrant,
	buildAuthorizationUrl,
	buildEndSessionUrl,
	calculatePKCECodeChallenge,
	clockTolerance,
	customFetch,
	discovery,
	fetchUserInfo,
	randomPKCECodeVerifier,
	refreshTokenGrant,
	skipSubjectCheck,
	tokenRevocation,
	type ClientAuth,
	type ClientMetadata,
	type IDToken,
	type ServerMetadata,
	type TokenEndpointResponse,
	type TokenEndpointResponseHelpers,
	type UserInfoResponse,
} from "openid-client";
import { fillLogoutTemplate } from "#lib/server/oidcLogout.ts";
import type { RequestEvent } from "@sveltejs/kit";
import { addHours, addWeeks, differenceInMinutes } from "date-fns";
import {
	OIDC_REQUEST_TIMEOUT_MS,
	discoverViaInternal,
	isRefusal,
	oidcFetch,
} from "#lib/server/oidcBackchannel.ts";
import { forgetGatewaySession, gatewaySessionCheck } from "#lib/server/gatewaySession.ts";
import { sha256 } from "#lib/utils/sha256.ts";
import { z } from "zod";
import { dev } from "$app/env";
import { redirect, type Cookies } from "@sveltejs/kit";
import { collections } from "#lib/server/database.ts";
import JSON5 from "json5";
import { logger } from "#lib/server/logger.ts";
import { adminTokenManager } from "./adminToken";
import type { User } from "#lib/types/User.ts";
import type { Session } from "#lib/types/Session.ts";
import { base } from "#lib/utils/base.ts";
import { isDBLocked } from "#lib/migrations/lock.ts";
import { retried, RefreshLocks, tokenUseEnd } from "#lib/server/refreshLock.ts";
import { open, seal, sealingAvailable } from "#lib/server/mcp/secretBox.ts";
import { Semaphores } from "#lib/types/Semaphore.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { isAlternativeRedirectUrl } from "#lib/server/alternativeRedirectUrls.ts";

export interface OIDCSettings {
	redirectURI: string;
}

/**
 * A token endpoint answer, in the shape the rest of the app reads: `expires_at` is epoch seconds,
 * and `claims()` throws when there is no ID token (openid-client 5's `TokenSet`).
 */
export interface TokenSet {
	access_token: string;
	token_type?: string;
	refresh_token?: string;
	id_token?: string;
	scope?: string;
	expires_at?: number;
	claims(): IDToken;
}

/** The userinfo claims; writable, as openid-client 5 typed them (a provider quirk is patched in place). */
export type UserinfoResponse = { -readonly [K in keyof UserInfoResponse]: UserInfoResponse[K] };

export interface OIDCUserInfo {
	token: TokenSet;
	userData: UserinfoResponse;
}

/**
 * How the Basic credentials are encoded: as openid-client 5 did, so `- _ . ! ~ * ' ( )` stay as they
 * are. openid-client 6's own `ClientSecretBasic` escapes those too. A provider that decodes the
 * credentials (RFC 6749 section 2.3.1) reads both forms alike; one that does not (GitLab) knows only
 * the unescaped form, and refuses the client otherwise.
 */
function encodeCredential(value: string): string {
	return encodeURIComponent(value).replace(/%20/g, "+");
}

/** HTTP Basic client authentication; an empty secret is sent as such (`ClientSecretBasic("")` throws). */
function basicAuth(secret: string): ClientAuth {
	return (_as, client, _body, headers) => {
		const credentials = `${encodeCredential(client.client_id)}:${encodeCredential(secret)}`;
		headers.set("authorization", `Basic ${btoa(credentials)}`);
	};
}

function toTokenSet(response: TokenEndpointResponse & TokenEndpointResponseHelpers): TokenSet {
	const expiresIn = response.expiresIn?.();
	return {
		access_token: response.access_token,
		token_type: response.token_type,
		refresh_token: response.refresh_token,
		id_token: response.id_token,
		scope: response.scope,
		expires_at: expiresIn === undefined ? undefined : Math.floor(Date.now() / 1000) + expiresIn,
		claims() {
			const claims = response.claims?.();
			if (!claims) throw new TypeError("id_token not present in TokenSet");
			return claims;
		},
	};
}

const stringWithDefault = (value: string) =>
	z
		.string()
		.default(value)
		.transform((el) => (el ? el : value));

export const OIDConfig = z
	.object({
		CLIENT_ID: stringWithDefault(appConfig.OPENID_CLIENT_ID),
		CLIENT_SECRET: stringWithDefault(appConfig.OPENID_CLIENT_SECRET),
		PROVIDER_URL: stringWithDefault(appConfig.OPENID_PROVIDER_URL),
		// Where this server reaches the issuer when that is not PROVIDER_URL
		// (the bundled Authelia on the compose network). Empty: use PROVIDER_URL.
		INTERNAL_URL: stringWithDefault(appConfig.OPENID_INTERNAL_URL),
		// The provider's logout page when it publishes no end_session_endpoint
		// (the bundled Authelia); `{redirect}` is where to land. See oidcLogout.ts.
		LOGOUT_URL: stringWithDefault(appConfig.OPENID_LOGOUT_URL),
		SCOPES: stringWithDefault(appConfig.OPENID_SCOPES),
		NAME_CLAIM: stringWithDefault(appConfig.OPENID_NAME_CLAIM).refine(
			(el) => !["preferred_username", "email", "picture", "sub"].includes(el),
			{ message: "nameClaim cannot be one of the restricted keys." }
		),
		TOLERANCE: stringWithDefault(appConfig.OPENID_TOLERANCE),
		RESOURCE: stringWithDefault(appConfig.OPENID_RESOURCE),
		ID_TOKEN_SIGNED_RESPONSE_ALG: z.string().optional(),
	})
	.parse(JSON5.parse(appConfig.OPENID_CONFIG || "{}"));

export const loginEnabled = !!OIDConfig.CLIENT_ID;

export const secure = z
	.boolean()
	.default(!(dev || appConfig.ALLOW_INSECURE_COOKIES))
	.parse(appConfig.COOKIE_SECURE);

// `none` is only needed when the session cookie must ride along on a
// cross-site request — the one case here is the app being embedded in
// someone else's iframe (the HuggingFace Space heritage this fork carries:
// HF Spaces frame the chat cross-origin, and a `lax` cookie is dropped on
// that third-party navigation). `ALLOW_IFRAME=true` is that deployment's own
// signal that it still needs the iframe, so only that case keeps the old
// `none` default; every other deployment defaults to `lax`, which also
// closes a CSRF gap a cross-site POST could otherwise ride a `none` cookie
// into (see the Origin/Content-Type checks in hooks/handle.ts).
export const sameSite = z
	.enum(["lax", "none", "strict"])
	.default(
		appConfig.ALLOW_IFRAME && secure && !dev && !appConfig.ALLOW_INSECURE_COOKIES ? "none" : "lax"
	)
	.parse(appConfig.COOKIE_SAMESITE === "" ? undefined : appConfig.COOKIE_SAMESITE);

/**
 * A post-login return path is accepted only when it is a same-origin path under
 * the app's base. Browsers treat `\` as `/` and drop tabs and newlines inside a
 * URL, so `/\evil.com`, `/%5Cevil.com` and `/\t/evil.com` all end up as
 * `//evil.com`; anything that could is refused rather than repaired (audit M3).
 */
export function sanitizeReturnPath(
	path: string | undefined | null,
	appBase: string = base
): string | undefined {
	if (!path || !path.startsWith("/")) {
		return undefined;
	}
	// eslint-disable-next-line no-control-regex
	const unsafe = /[\\\u0000-\u0020\u007f-\u009f]/;
	if (unsafe.test(path)) {
		return undefined;
	}
	let decoded: string;
	try {
		decoded = decodeURIComponent(path.split(/[?#]/)[0]);
	} catch {
		return undefined;
	}
	// eslint-disable-next-line no-control-regex
	if (/[\\\u0000-\u001f\u007f-\u009f]/.test(decoded) || decoded.startsWith("//")) {
		return undefined;
	}
	let url: URL;
	try {
		url = new URL(path, "http://sanitize.invalid");
	} catch {
		return undefined;
	}
	if (url.origin !== "http://sanitize.invalid" || url.pathname.startsWith("//")) {
		return undefined;
	}
	if (appBase && url.pathname !== appBase && !url.pathname.startsWith(`${appBase}/`)) {
		return undefined;
	}
	return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * One-shot guard used when restarting the OAuth flow after a callback that was started
 * in another browser (e.g. "Open in Safari" from an in-app browser). Prevents redirect loops.
 */
const loginRetryCookieName = "hfChat-loginRetry";

export function hasLoginRetryCookie(cookies: Cookies): boolean {
	return cookies.get(loginRetryCookieName) === "1";
}

export function setLoginRetryCookie(cookies: Cookies) {
	cookies.set(loginRetryCookieName, "1", {
		path: "/",
		// `strict` would keep this cookie from being sent on the cross-site IdP -> callback
		// navigation, which is exactly where the loop guard must be observable
		sameSite: sameSite === "strict" ? "lax" : sameSite,
		secure,
		httpOnly: true,
		maxAge: 5 * 60,
	});
}

export function clearLoginRetryCookie(cookies: Cookies) {
	cookies.delete(loginRetryCookieName, { path: "/" });
}

/**
 * What a failed code exchange may put in the log: which check failed and what the provider called it.
 * Never the error itself, whose `cause` holds the provider's answer or the ID token's claims; of that
 * only a string `code` is kept, which is where a network or certificate failure says what it was.
 */
export function signInFailureFields(err: unknown): Record<string, unknown> {
	const { name, message, code, error, status, cause } = (err ?? {}) as Record<string, unknown>;
	const causeCode = (cause as { code?: unknown } | undefined)?.code;
	return {
		name,
		reason: message,
		code,
		error,
		status,
		...(cause instanceof Error && typeof causeCode === "string" ? { causeCode } : {}),
	};
}

export function refreshSessionCookie(cookies: Cookies, sessionId: string) {
	cookies.set(appConfig.COOKIE_NAME, sessionId, {
		path: "/",
		// So that it works inside the space's iframe
		sameSite,
		secure,
		httpOnly: true,
		expires: addWeeks(new Date(), 2),
	});
}

/**
 * The session's new oauth through the person's grant: undefined when they have none (the session's
 * own refresh token, or none, applies as it always did), `"refused"` when the IdP refused the grant
 * (the session ends, as a refused refresh always did), else the oauth with the shared access token.
 * Loaded lazily: the grant module itself calls back into this one for the IdP's refresh and revoke.
 */
async function refreshSessionViaGrant(
	userId: ObjectId,
	current: NonNullable<Session["oauth"]>
): Promise<Session["oauth"] | "refused" | undefined> {
	if (!userId) return undefined;
	const grants = await import("#lib/server/schedules/grants.ts");
	if (!(await grants.hasGrant(userId))) return undefined;
	try {
		const access = await grants.accessTokenFor(userId, {
			leewayMs: 5 * 60_000,
			// A request does not wait long for another refresh in flight.
			lockWaitMs: grants.SESSION_LOCK_WAIT_MS,
		});
		// The same token is nothing new only while the session's own copy has time.
		if (access.value === current.token.value && current.token.expiresAt.getTime() > Date.now()) {
			return undefined;
		}
		const expiresAt = tokenUseEnd(access.expiresAt);
		if (expiresAt.getTime() <= Date.now()) throw new NoVerdictError();
		return { ...current, token: { value: access.value, expiresAt } };
	} catch (err) {
		if (err instanceof grants.GrantMissingError) return undefined;
		if (err instanceof grants.GrantRefusedError) return "refused";
		// Anything else (the database, another refresh holding the lock, the IdP unreachable) is not a
		// verdict on the grant: the session keeps a token that is still good, else the request fails.
		if (current.token.expiresAt.getTime() <= Date.now()) throw new NoVerdictError(err);
		logger.warn({ err }, "Session token refresh failed; keeping the current token while it lasts");
		return undefined;
	}
}

/** The refresh of an expired token gave no verdict: the request is neither signed in nor out. */
export class NoVerdictError extends Error {
	constructor(cause?: unknown) {
		super(
			cause instanceof Error
				? cause.message
				: "The session's token could not be refreshed yet. Try again.",
			{ cause }
		);
		this.name = "NoVerdictError";
	}
}

/** The session store failed, which says nothing about the sign-in. */
class SessionStoreError extends Error {}

const fromSessionStore = <T>(query: Promise<T>): Promise<T> =>
	query.catch((cause) => {
		throw new SessionStoreError("The session store failed", { cause });
	});

/** A session's own refreshed tokens, and the spent refresh token they replace. */
interface UnstoredSession {
	replaces: string;
	oauth: NonNullable<Session["oauth"]>;
}

function mapSecrets(
	{ replaces, oauth }: UnstoredSession,
	f: (secret: string) => string
): UnstoredSession {
	return {
		replaces: f(replaces),
		oauth: {
			token: { ...oauth.token, value: f(oauth.token.value) },
			refreshToken: oauth.refreshToken && f(oauth.refreshToken),
			idToken: oauth.idToken && f(oauth.idToken),
		},
	};
}

/** Held sealed where there is a key to seal with. */
const sessionLocks = new RefreshLocks<UnstoredSession>({
	expiresAt: ({ oauth }) => oauth.token.expiresAt,
	hide: (tokens) => (sealingAvailable() ? mapSecrets(tokens, seal) : tokens),
	show: (tokens) => (sealingAvailable() ? mapSecrets(tokens, open) : tokens),
});

const sessionLockKey = (sessionId: string) => `${Semaphores.OAUTH_TOKEN_REFRESH}:${sessionId}`;

/** Drops the tokens kept for a session that is over. */
export const forgetSessionTokens = (sessionId: string): Promise<void> =>
	sessionLocks.forget(sessionLockKey(sessionId));

/** Stores them over the token they replace only; false when the database will not take them. */
function storeSessionTokens(
	sessionId: string,
	{ replaces, oauth }: { replaces: string; oauth: NonNullable<Session["oauth"]> }
): Promise<boolean> {
	return retried(() =>
		collections.sessions.updateOne(
			{ sessionId, "oauth.refreshToken": replaces },
			{ $set: { oauth, updatedAt: new Date() } }
		)
	).then(
		() => true,
		(err) => {
			logger.warn({ err }, "Could not store the session's refreshed tokens");
			return false;
		}
	);
}

export async function findUser(
	sessionId: string,
	coupledCookieHash: string | undefined,
	url: URL
): Promise<{
	user: User | null;
	invalidateSession: boolean;
	oauth?: Session["oauth"];
	/** The session's OIDC `auth_time`, from the document already loaded
	 * here — the /code freshness guard reads it without another query. */
	authTime?: Date;
}> {
	const session = await collections.sessions.findOne({ sessionId });

	if (!session) {
		return { user: null, invalidateSession: false };
	}

	if (coupledCookieHash && session.coupledCookieHash !== coupledCookieHash) {
		return { user: null, invalidateSession: true };
	}

	// The row may carry the person key (ADR 0161); the request acts as the Cerea user.
	const userId = session.userId ? await userIdOfOwner(session.userId) : null;

	// A person with a background grant (every login writes one when the IdP issues a refresh
	// token) is refreshed through it, never with a copy of the session's own: IdPs rotate refresh
	// tokens, so sessions and scheduled runs must share one serialised, rotating token.
	if (
		session.oauth?.token &&
		userId &&
		differenceInMinutes(session.oauth.token.expiresAt, new Date()) < 5
	) {
		const viaGrant = await refreshSessionViaGrant(userId, session.oauth);
		if (viaGrant === "refused") return { user: null, invalidateSession: true };
		if (viaGrant) {
			// The grant holds the token: a session row that cannot be written asks it again next time.
			// Over the token read above only: a sign-in may have given the session a newer one since.
			const written = await collections.sessions
				.updateOne(
					{ sessionId, "oauth.token.value": session.oauth.token.value },
					{ $set: { oauth: viaGrant, updatedAt: new Date() } }
				)
				.catch((err) => {
					logger.warn({ err }, "Could not store the session's token");
					return undefined;
				});
			const newer =
				written?.matchedCount === 0 ? await collections.sessions.findOne({ sessionId }) : null;
			session.oauth = newer?.oauth ?? viaGrant;
		}
	}

	// Check if OAuth token needs refresh
	if (
		session.oauth?.token &&
		session.oauth.refreshToken &&
		differenceInMinutes(session.oauth.token.expiresAt, new Date()) < 5
	) {
		const lockKey = sessionLockKey(sessionId);

		// Acquire lock for token refresh
		// A database error is not "another refresh holds it": with a token that is still good, or a
		// newer one kept here, the request goes on, else the error stands (it must not sign out).
		const expiresAt = session.oauth.token.expiresAt;
		let failed: unknown;
		const lock = await sessionLocks.take(lockKey).catch((err) => {
			failed = err;
			logger.warn({ err }, "Could not take the token refresh lock");
			return false as const;
		});
		if (lock) {
			try {
				// Read again: another request may have refreshed, and rotated the token, since.
				const current = await fromSessionStore(collections.sessions.findOne({ sessionId }));
				if (!current) {
					lock.unstored = undefined;
					return { user: null, invalidateSession: false };
				}
				session.oauth = current.oauth;
				// Kept tokens count only while the session still has the token they replace.
				if (current.oauth?.refreshToken !== lock.unstored?.replaces) lock.unstored = undefined;
				if (lock.unstored) session.oauth = lock.unstored.oauth;
				const held = session.oauth;
				if (held?.refreshToken && differenceInMinutes(held.token.expiresAt, new Date()) < 5) {
					// Attempt to refresh the token
					const newTokenSet = await refreshOAuthToken(
						{ redirectURI: `${appConfig.PUBLIC_ORIGIN}${base}/login/callback` },
						held.refreshToken,
						url
					);
					const answered = newTokenSet && tokenSetToSessionOauth(newTokenSet);
					if (!answered) throw new Error("The identity provider returned no access token.");

					// A token the answer does not repeat stays (RFC 6749 section 6).
					const updatedOAuth = {
						...answered,
						refreshToken: answered.refreshToken ?? held.refreshToken,
						idToken: answered.idToken ?? held.idToken,
					};
					lock.unstored = {
						replaces: lock.unstored?.replaces ?? held.refreshToken,
						oauth: updatedOAuth,
					};
					session.oauth = updatedOAuth;
				}
				if (lock.unstored && (await storeSessionTokens(sessionId, lock.unstored))) {
					lock.unstored = undefined;
				}
			} catch (err) {
				// Only a refusal by the provider ends the sign-in.
				if (await isRefusal(err)) {
					lock.unstored = undefined;
					logger.error(err, "Error during token refresh:");
					return { user: null, invalidateSession: true };
				}
				const cause = err instanceof SessionStoreError ? err.cause : err;
				// As when the lock cannot be taken: go on with a token that is still good.
				if (new Date() > (session.oauth?.token.expiresAt ?? expiresAt)) {
					throw new NoVerdictError(cause);
				}
				logger.warn({ err: cause }, "Could not refresh the session's token");
			} finally {
				await lock.release();
			}
		} else {
			const kept = sessionLocks.kept(lockKey);
			if (
				kept &&
				kept.replaces === session.oauth.refreshToken &&
				new Date() < kept.oauth.token.expiresAt
			) {
				session.oauth = kept.oauth;
			} else if (new Date() > expiresAt) {
				if (failed) throw new NoVerdictError(failed);
				// Another refresh has the lock: give it a while.
				for (let attempts = 0; attempts < 20 && (await isDBLocked(lockKey)); attempts++) {
					await new Promise((resolve) => setTimeout(resolve, 200));
				}

				const updated = await collections.sessions.findOne({ sessionId });
				if (!updated) return { user: null, invalidateSession: true };
				const newer = sessionLocks.kept(lockKey);
				session.oauth =
					newer && newer.replaces === updated.oauth?.refreshToken ? newer.oauth : updated.oauth;
				if (!session.oauth) throw new NoVerdictError();
			}
		}
		// Whatever happened above, an expired token is never passed as signed in.
		if (session.oauth?.token && new Date() > session.oauth.token.expiresAt) {
			if (!session.oauth.refreshToken) return { user: null, invalidateSession: true };
			// A lock that is still held says nothing about the sign-in: fail this request only.
			throw new NoVerdictError();
		}
	} else if (session.oauth?.token && !session.oauth.refreshToken) {
		if (new Date() > session.oauth.token.expiresAt) {
			return { user: null, invalidateSession: true };
		}
	}

	return {
		user: userId ? await loadUser(userId) : null,
		invalidateSession: false,
		oauth: session.oauth,
		authTime: session.authTime,
	};
}
/** The request's user, without any former person key another account lays claim to (ADR 0161). */
async function loadUser(userId: ObjectId) {
	const user = await collections.users.findOne({ _id: userId });
	return user && (await withUsableFormerIds(user));
}

export const authCondition = (locals: App.Locals) => {
	if (!locals.user && !locals.sessionId) {
		throw new Error("User or sessionId is required");
	}

	return locals.user
		? { userId: locals.user._id }
		: { sessionId: locals.sessionId, userId: { $exists: false } };
};

export function tokenSetToSessionOauth(tokenSet: TokenSet): Session["oauth"] {
	if (!tokenSet.access_token) {
		return undefined;
	}

	return {
		token: {
			value: tokenSet.access_token,
			expiresAt: tokenSet.expires_at
				? tokenUseEnd(new Date(tokenSet.expires_at * 1000))
				: addWeeks(new Date(), 2),
		},
		refreshToken: tokenSet.refresh_token || undefined,
		// Kept for `id_token_hint` on logout, and for nothing else.
		idToken: tokenSet.id_token || undefined,
	};
}

/**
 * How a sign-in treats `offline_access`: `auto` asks for it when the issuer lists it, `skip` never does
 * (the person already has a background grant, and an IdP such as Authelia cannot remember consent for a
 * request that includes it, so asking at every sign-in would show a consent screen every time), `force`
 * asks even so (the one extra round that restores a grant that is missing).
 */
export type OfflineMode = "auto" | "skip" | "force";

/** Set once a sign-in has settled whether this browser's person has background access: `1` they do, `0` the issuer issued none. */
export const BACKGROUND_COOKIE = "hfChat-bgAccess";

export function setBackgroundCookie(cookies: Cookies, issued: boolean) {
	cookies.set(BACKGROUND_COOKIE, issued ? "1" : "0", {
		path: "/",
		// `strict` would keep it off the cross-site return from the IdP, as for the login retry cookie.
		sameSite: sameSite === "strict" ? "lax" : sameSite,
		secure,
		httpOnly: true,
		maxAge: 60 * 60 * 24 * (issued ? 365 : 30),
	});
}

/**
 * The scopes the login asks for: the configured ones, plus `offline_access` when the issuer lists
 * it (`OPENID_OFFLINE_ACCESS=off` never adds it) and the mode allows. That is what makes the IdP
 * issue a refresh token, which the per-user background grant (`schedules/grants.ts`) keeps so
 * sessions and scheduled chats can refresh while nobody is signed in. Asking for a scope the client is
 * not allowed is `invalid_scope`, so an error on a sign-in that asked for it falls back, once per
 * browser, to a sign-in without it (`offline` says whether it was added, so the callback can tell).
 */
export function loginScopes(
	offered?: unknown,
	mode: OfflineMode = "auto"
): { scope: string; offline: boolean } {
	const scopes = OIDConfig.SCOPES.split(/\s+/).filter(Boolean);
	const listed = Array.isArray(offered) ? offered.map(String) : undefined;
	const wanted =
		mode !== "skip" &&
		appConfig.OPENID_OFFLINE_ACCESS !== "off" &&
		!scopes.includes("offline_access") &&
		Boolean(listed?.includes("offline_access"));
	if (wanted) scopes.push("offline_access");
	return { scope: scopes.join(" "), offline: wanted };
}

/** Whether a sign-in could ask for `offline_access` at all (the issuer lists it, and nothing turns it off). */
export async function offlineAccessAvailable(settings: OIDCSettings, url: URL): Promise<boolean> {
	try {
		const client = await getOIDCClient(settings, url);
		return loginScopes(client.serverMetadata().scopes_supported, "force").offline;
	} catch {
		return false;
	}
}

/**
 * Generates a CSRF token using the user sessionId. Note that we don't need a secret because sessionId is enough.
 */
async function generateCsrfToken(
	sessionId: string,
	redirectUrl: string,
	next?: string,
	offline?: boolean
): Promise<string> {
	const sanitizedNext = sanitizeReturnPath(next);
	const data = {
		expiration: addHours(new Date(), 1).getTime(),
		redirectUrl,
		...(sanitizedNext ? { next: sanitizedNext } : {}),
		...(offline ? { offline: true } : {}),
	} as {
		expiration: number;
		redirectUrl: string;
		next?: string;
		offline?: boolean;
	};

	return Buffer.from(
		JSON.stringify({
			data,
			signature: await sha256(JSON.stringify(data) + "##" + sessionId),
		})
	).toString("base64");
}

let lastConfig: Configuration | null = null;
let lastConfigClientId: string | null = null;
let lastIssuerFetchedAt: Date | null = null;
let lastServerMetadata: ServerMetadata | null = null;

/** Plain `http:` is refused by openid-client unless allowed: only a deployment whose issuer (or back-channel) is on `http:` needs it (dev, tests, the compose network). */
function usesPlainHttp(): boolean {
	return [OIDConfig.PROVIDER_URL, OIDConfig.INTERNAL_URL].some((u) => /^http:/i.test(u));
}

async function discoverServerMetadata(): Promise<ServerMetadata> {
	if (OIDConfig.INTERNAL_URL) {
		// Back-channel over the compose network (oidcBackchannel.ts): no
		// hairpin through the proxy, so no CA bundle to keep in step.
		return discoverViaInternal(OIDConfig.PROVIDER_URL, OIDConfig.INTERNAL_URL);
	}
	// Discovered from the well-known URL itself: openid-client 6 compares the issuer strictly (down
	// to a trailing slash) when given the bare issuer, and skips that for a `/.well-known/` URL. The
	// comparison is made here instead, slash-insensitively, as `discoverViaInternal` does.
	const providerUrl = OIDConfig.PROVIDER_URL.replace(/\/+$/, "");
	const found = await discovery(
		new URL(`${providerUrl}/.well-known/openid-configuration`),
		OIDConfig.CLIENT_ID,
		undefined,
		undefined,
		{
			timeout: OIDC_REQUEST_TIMEOUT_MS / 1000,
			[customFetch]: oidcFetch(),
			...(usesPlainHttp() ? { execute: [allowInsecureRequests] } : {}),
		}
	);
	const metadata = found.serverMetadata();
	if (String(metadata.issuer).replace(/\/+$/, "") !== providerUrl) {
		throw new Error(
			`OIDC discovery at ${providerUrl} reports issuer ${metadata.issuer}, not ${OIDConfig.PROVIDER_URL}`
		);
	}
	return metadata;
}

async function getOIDCClient(_settings: OIDCSettings, url: URL): Promise<Configuration> {
	const stale =
		lastServerMetadata !== null &&
		lastIssuerFetchedAt !== null &&
		differenceInMinutes(new Date(), lastIssuerFetchedAt) >= 10;
	let refreshed = false;
	if (!lastServerMetadata || stale) {
		try {
			lastServerMetadata = await discoverServerMetadata();
			lastIssuerFetchedAt = new Date();
			refreshed = true;
		} catch (err) {
			// A refresh that fails keeps the issuer we already have: the provider's metadata rarely
			// changes, and an unreachable provider must not take sign-in down with it. With none yet,
			// the error stands.
			if (!lastServerMetadata) throw err;
			logger.warn(
				{ err: String(err) },
				"oidc_discovery_refresh_failed: keeping the previous issuer"
			);
			lastIssuerFetchedAt = new Date();
		}
	}

	const metadata = lastServerMetadata;

	let clientId = OIDConfig.CLIENT_ID;
	if (clientId === "__CIMD__") {
		// See https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/
		clientId = new URL(
			`${base}/.well-known/oauth-cimd`,
			appConfig.PUBLIC_ORIGIN || url.origin
		).toString();
	}

	// The configuration (it holds the JWKS cache) is kept until the issuer is discovered again.
	if (lastConfig && !refreshed && lastConfigClientId === clientId) return lastConfig;

	const client_config: Partial<ClientMetadata> = {
		client_secret: OIDConfig.CLIENT_SECRET,
		id_token_signed_response_alg: OIDConfig.ID_TOKEN_SIGNED_RESPONSE_ALG || undefined,
		// openid-client 5 allowed no clock skew unless configured; 6 would allow 30 s.
		[clockTolerance]: Number(OIDConfig.TOLERANCE) || 0,
	};

	const alg_supported = metadata["id_token_signing_alg_values_supported"];

	if (Array.isArray(alg_supported)) {
		// Prefer RS256, not `alg_supported[0]`.
		//
		// `id_token_signing_alg_values_supported` is a *set* in the discovery
		// spec — its order carries no meaning, and no provider promises to sign
		// with whatever happens to be printed first. Taking element zero reads a
		// preference into an array that has none, and then demands an algorithm
		// the provider advertises but does not use.
		//
		// Keycloak is the case that shows it. It lists thirteen algorithms with
		// PS384 first and RS256 at index seven, and signs with RS256 — so the
		// login completes, the provider issues a correct token, and the callback
		// fails with `unexpected JWT alg received, expected PS384, got: RS256`.
		// Nothing in that message suggests the client chose the algorithm
		// arbitrarily.
		//
		// RS256 is the right default because OIDC Core requires every provider
		// to support it for the authorization code flow, so preferring it can
		// only ever pick something the provider really signs with.
		// `ID_TOKEN_SIGNED_RESPONSE_ALG` still overrides, for a provider that
		// genuinely uses something else.
		client_config.id_token_signed_response_alg ??= alg_supported.includes("RS256")
			? "RS256"
			: alg_supported[0];
	}

	// Client authentication as openid-client 5 chose it: Basic, unless the provider lists Post but
	// not Basic (6 defaults to Post).
	const methods = metadata.token_endpoint_auth_methods_supported;
	const secret = OIDConfig.CLIENT_SECRET;
	const useSecretPost =
		methods && !methods.includes("client_secret_basic") && methods.includes("client_secret_post");
	// No secret configured: 5 still sent the credentials, with an empty secret; 6 refuses to
	// (`ClientSecretPost("")` throws).
	const auth: ClientAuth = useSecretPost
		? secret
			? ClientSecretPost(secret)
			: (_as, client, body) => {
					body.set("client_id", client.client_id);
					body.set("client_secret", "");
				}
		: basicAuth(secret);

	const config = new Configuration(metadata, clientId, client_config, auth);
	config.timeout = OIDC_REQUEST_TIMEOUT_MS / 1000;
	// Timeout for every request, and with the back-channel the forwarded headers on token, JWKS,
	// userinfo and revocation as well: the IdP mints tokens whose `iss` is the public issuer.
	config[customFetch] = oidcFetch(OIDConfig.INTERNAL_URL ? OIDConfig.PROVIDER_URL : undefined);
	if (usesPlainHttp()) allowInsecureRequests(config);
	lastConfig = config;
	lastConfigClientId = clientId;
	return config;
}

export async function getOIDCAuthorizationUrl(
	settings: OIDCSettings,
	params: {
		sessionId: string;
		next?: string;
		url: URL;
		cookies: Cookies;
		/**
		 * Forces the IdP to re-authenticate the person right now, rather than
		 * answering from its own SSO session with whatever `auth_time` the
		 * original login carried. The terminal's step-up rule (ADR 0090 D6)
		 * needs this: sending a stale session through a plain login is a
		 * no-op at most IdPs (Authelia included) — they see an active SSO
		 * session and never reprompt, so `auth_time` never moves and the
		 * person is stuck unable to ever open a terminal. `prompt=login`
		 * (OIDC Core: the AS "MUST attempt to actively re-authenticate")
		 * is sent alone: `max_age=0` must NOT accompany it. Authelia's
		 * `RequestFormRequiresLogin` returns true for `max_age=0`
		 * unconditionally (`age == 0 ||`), so every authorization request
		 * bounces to the password prompt again after a successful login and
		 * the flow never reaches the callback. `prompt=login` alone is
		 * satisfied once the login is newer than the request.
		 */
		reauth?: boolean;
		/** How this sign-in treats `offline_access` (default `auto`). */
		offline?: OfflineMode;
	}
): Promise<string> {
	const client = await getOIDCClient(settings, params.url);
	const { scope, offline } = loginScopes(client.serverMetadata().scopes_supported, params.offline);
	const csrfToken = await generateCsrfToken(
		params.sessionId,
		settings.redirectURI,
		sanitizeReturnPath(params.next),
		offline
	);

	const codeVerifier = randomPKCECodeVerifier();
	const codeChallenge = await calculatePKCECodeChallenge(codeVerifier);

	params.cookies.set("hfChat-codeVerifier", codeVerifier, {
		path: "/",
		sameSite,
		secure,
		httpOnly: true,
		expires: addHours(new Date(), 1),
	});

	const target = buildAuthorizationUrl(client, {
		client_id: client.clientMetadata().client_id,
		scope,
		response_type: "code",
		redirect_uri: new URL(settings.redirectURI).href,
		code_challenge_method: "S256",
		code_challenge: codeChallenge,
		state: csrfToken,
		...(OIDConfig.RESOURCE ? { resource: OIDConfig.RESOURCE } : {}),
		...(params.reauth ? { prompt: "login" } : {}),
	});
	// Spaces as %20, not +: in the query only (a "+" elsewhere in the URL is not ours to touch).
	target.search = target.search.replace(/\+/g, "%20");
	return target.href;
}

/**
 * Where to send the browser to end the session at the provider, or `null` when
 * the provider advertises no such endpoint.
 *
 * This is the half of signing out that the local cookie cannot do. Clearing our
 * own session while the directory's stays live means the next navigation
 * re-authenticates silently — the person appears never to have signed out.
 *
 * `null` rather than a throw for a provider without an `end_session_endpoint`:
 * ending the local session is still a correct, if partial, sign-out, and
 * refusing to do it because the provider cannot do more would be worse.
 */
export async function getOIDCLogoutUrl(
	settings: OIDCSettings,
	params: { url: URL; idToken?: string; postLogoutRedirectUri: string }
): Promise<string | null> {
	if (!loginEnabled) return null;
	// Configured first, like the gateway's per-provider override: it is how a
	// provider without an end_session_endpoint (Authelia) is signed out of at
	// all, and it needs no discovery round trip.
	if (OIDConfig.LOGOUT_URL) {
		return fillLogoutTemplate(OIDConfig.LOGOUT_URL, params.postLogoutRedirectUri);
	}
	try {
		const client = await getOIDCClient(settings, params.url);
		if (!client.serverMetadata().end_session_endpoint) return null;
		const target = buildEndSessionUrl(client, {
			post_logout_redirect_uri: params.postLogoutRedirectUri,
			client_id: client.clientMetadata().client_id,
			...(params.idToken ? { id_token_hint: params.idToken } : {}),
		});
		target.search = target.search.replace(/\+/g, "%20");
		return target.href;
	} catch (err) {
		// Discovery is a network call, and a logout must not fail on it: the
		// local session is already gone by the time this is asked.
		logger.warn({ err }, "oidc_logout_url_unavailable: signing out locally only");
		return null;
	}
}

export async function getOIDCUserData(
	settings: OIDCSettings,
	code: string,
	codeVerifier: string,
	iss: string | undefined,
	url: URL
): Promise<OIDCUserInfo> {
	const client = await getOIDCClient(settings, url);
	// The authorization response as the callback route validated it: the CSRF `state` was checked
	// there, so only `code` (and `iss`, when the provider sent it) go to the library. It sends the
	// URL minus its query as `redirect_uri`.
	const callbackUrl = new URL(settings.redirectURI);
	callbackUrl.search = "";
	callbackUrl.searchParams.set("code", code);
	if (iss) callbackUrl.searchParams.set("iss", iss);
	const token = toTokenSet(
		await authorizationCodeGrant(client, callbackUrl, {
			pkceCodeVerifier: codeVerifier,
			// openid-client 5 required an ID token in the answer; 6 accepts one without, unless told.
			idTokenExpected: true,
		})
	);
	// The userinfo subject must be the ID token's: no fallback on the login path.
	const userData = await fetchUserInfo(client, token.access_token, token.claims().sub);

	return { token, userData };
}

/**
 * Validates a bearer access token issued by this deployment's provider and
 * returns its claims — the userinfo-only path, for a caller that already
 * holds a token and has no browser to run an exchange.
 *
 * The caller is the machine pairing endpoint: the enroll CLI presents the
 * token the enrollment flow minted (client `opencode-enrollment`, a secret-
 * less public client) and the chat maps `sub` onto a user row. The provider
 * accepts any valid bearer from its own issuer at userinfo, whatever client
 * minted it — verified live against Authelia 4.39.22 (the bundled IdP), and
 * it is how userinfo is specified to work; client authentication is a token
 * *endpoint* concern.
 */
export async function getOIDCUserFromToken(
	settings: OIDCSettings,
	token: string,
	url: URL
): Promise<UserinfoResponse> {
	const client = await getOIDCClient(settings, url);
	return fetchUserInfo(client, token, skipSubjectCheck);
}

/**
 * Refreshes an OAuth token using the refresh token
 */
export async function refreshOAuthToken(
	settings: OIDCSettings,
	refreshToken: string,
	url: URL
): Promise<TokenSet | null> {
	const client = await getOIDCClient(settings, url);
	return toTokenSet(await refreshTokenGrant(client, refreshToken));
}

/**
 * Revokes a token at the provider, when it publishes a revocation endpoint. Best effort: false
 * when it cannot be asked or declines, never a throw (a revoke is housekeeping, not a gate).
 */
export async function revokeOAuthToken(
	settings: OIDCSettings,
	token: string,
	url: URL,
	hint: "refresh_token" | "access_token" = "refresh_token"
): Promise<boolean> {
	try {
		const client = await getOIDCClient(settings, url);
		if (!client.serverMetadata().revocation_endpoint) return false;
		await tokenRevocation(client, token, { token_type_hint: hint });
		return true;
	} catch (err) {
		logger.info({ err }, "oidc_revoke_unavailable");
		return false;
	}
}

export async function validateAndParseCsrfToken(
	token: string,
	sessionId: string
): Promise<{
	/** This is the redirect url that was passed to the OIDC provider */
	redirectUrl: string;
	/** Relative path (within this app) to return to after login */
	next?: string;
	/** The login also asked for `offline_access` (so an `invalid_scope` may be about it). */
	offline?: boolean;
} | null> {
	try {
		const { data, signature } = z
			.object({
				data: z.object({
					expiration: z.number().int(),
					redirectUrl: z.string().url(),
					next: z.string().optional(),
					offline: z.boolean().optional(),
				}),
				signature: z.string().length(64),
			})
			.parse(JSON.parse(token));

		const reconstructSign = await sha256(JSON.stringify(data) + "##" + sessionId);

		if (data.expiration > Date.now() && signature === reconstructSign) {
			return {
				redirectUrl: data.redirectUrl,
				next: sanitizeReturnPath(data.next),
				...(data.offline ? { offline: true } : {}),
			};
		}
	} catch (e) {
		logger.error(e, "Error validating and parsing CSRF token");
	}
	return null;
}

type CookieRecord = Cookies;

export async function getCoupledCookieHash(cookie: CookieRecord): Promise<string | undefined> {
	if (!appConfig.COUPLE_SESSION_WITH_COOKIE_NAME) {
		return undefined;
	}

	const cookieValue = cookie.get(appConfig.COUPLE_SESSION_WITH_COOKIE_NAME);

	if (!cookieValue) {
		return "no-cookie";
	}

	return await sha256(cookieValue);
}

export async function authenticateRequest(
	cookie: CookieRecord,
	url: URL
): Promise<
	App.Locals & { secretSessionId: string; gatewayUnavailable?: boolean; unverified?: boolean }
> {
	const token = cookie.get(appConfig.COOKIE_NAME);

	let secretSessionId: string | null = null;
	let sessionId: string | null = null;

	if (token) {
		secretSessionId = token;
		sessionId = await sha256(token);

		const result = await findUser(sessionId, await getCoupledCookieHash(cookie), url).catch(
			(err) => {
				if (!(err instanceof NoVerdictError)) throw err;
				logger.warn({ err }, "Could not check the sign-in");
				return null;
			}
		);
		// The cookie and the session stay: a later request may get the verdict.
		if (!result) {
			return { user: undefined, sessionId, secretSessionId, isAdmin: false, unverified: true };
		}

		// The gateway decides admin and whether the account is still active
		// (gatewaySession.ts, ADR 0093 §4.4): `ended` on the session's own
		// token deletes it here, which is how a directory deprovisioning or a
		// merge elsewhere reaches the chat within a minute. `null` — no
		// gateway, a shared key, or no token — changes nothing. `unavailable`
		// (unreachable for more than five minutes) neither ends the session
		// nor treats it as valid: the caller answers 503 instead of guessing.
		const gateway =
			result.user && result.oauth?.token?.value
				? await gatewaySessionCheck(sessionId, result.oauth.token.value)
				: null;
		if (gateway?.kind === "ended") {
			forgetGatewaySession(sessionId);
			await collections.sessions.deleteOne({ sessionId });
			result.user = null;
			result.invalidateSession = true;
		}

		if (result.invalidateSession) {
			secretSessionId = crypto.randomUUID();
			sessionId = await sha256(secretSessionId);

			if (await collections.sessions.findOne({ sessionId })) {
				throw new Error("Session ID collision");
			}
		}

		return {
			user: result.user ?? undefined,
			token: result.oauth?.token?.value,
			sessionId,
			secretSessionId,
			gatewayUnavailable: gateway?.kind === "unavailable",
			authTime: result.user ? result.authTime : undefined,
			// `gateway === null` means there is no gateway to defer to at all (a
			// non-gateway deployment, or a shared key) — admin then still comes
			// from the persisted user, exactly as it did before the gateway had
			// any say. A gateway that _is_ in play, but temporarily unreachable
			// (`open`) or outright refusing (`ended`, handled above), is not
			// "no gateway": it does not fall back to the persisted flag, since
			// that flag is meaningless once the gateway is the authority.
			isAdmin:
				(gateway === null
					? Boolean(result.user?.isAdmin)
					: gateway.kind === "valid" && gateway.isAdmin) || adminTokenManager.isAdmin(sessionId),
		};
	}

	// Generate new session if none exists
	secretSessionId = crypto.randomUUID();
	sessionId = await sha256(secretSessionId);

	if (await collections.sessions.findOne({ sessionId })) {
		throw new Error("Session ID collision");
	}

	return { user: undefined, sessionId, secretSessionId, isAdmin: false };
}

export async function triggerOauthFlow({ url, locals, cookies }: RequestEvent): Promise<Response> {
	// const referer = request.headers.get("referer");
	// let redirectURI = `${(referer ? new URL(referer) : url).origin}${base}/login/callback`;
	let redirectURI = `${url.origin}${base}/login/callback`;

	// TODO: Handle errors if provider is not responding

	if (url.searchParams.has("callback")) {
		const callback = url.searchParams.get("callback") || redirectURI;
		if (isAlternativeRedirectUrl(appConfig.ALTERNATIVE_REDIRECT_URLS, callback)) {
			redirectURI = callback;
		}
	}

	// Preserve a safe in-app return path after login.
	// Priority: explicit ?next=... (must be an absolute path), else the current path (when auto-login kicks in).
	let next: string | undefined = undefined;
	const nextParam = sanitizeReturnPath(url.searchParams.get("next"));
	if (nextParam) {
		// Only accept absolute in-app paths to prevent open redirects
		next = nextParam;
	} else if (!url.pathname.startsWith(`${base}/login`)) {
		// For automatic login on protected pages, return to the page the user was on
		next = sanitizeReturnPath(`${url.pathname}${url.search}`) ?? `${base}/`;
	} else {
		next = sanitizeReturnPath(`${base}/`) ?? "/";
	}

	// The terminal's step-up (ADR 0090 D6): `?reauth=1` forces the IdP to
	// re-authenticate instead of answering from its own SSO session, which
	// is the only way a stale `auth_time` ever becomes fresh again.
	const reauth = url.searchParams.get("reauth") === "1";

	// Background access is asked for with the first sign-in, or when it is found missing afterwards
	// (`?offline=1`); a browser that has settled it does not ask again (see `OfflineMode`).
	const offline: OfflineMode =
		url.searchParams.get("offline") === "1"
			? "force"
			: cookies.get(BACKGROUND_COOKIE)
				? "skip"
				: "auto";

	const authorizationUrl = await getOIDCAuthorizationUrl(
		{ redirectURI },
		{ sessionId: locals.sessionId, next, url, cookies, reauth, offline }
	);

	// SvelteKit 3 refuses `redirect()` to another origin unless it is told so: the provider's page is one.
	// It is thrown, not returned, so that the framework adds the cookies set above to the answer.
	throw redirect(302, authorizationUrl, { external: true });
}
