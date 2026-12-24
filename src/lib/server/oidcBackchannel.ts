/**
 * Server-to-server OIDC over an internal URL.
 *
 * In the Pystino stack the bundled Authelia is published to browsers at
 * `https://<origin>/authelia` and reachable from this container at
 * `http://authelia:9091/authelia`. Calling the public URL from here hairpins
 * through the proxy's TLS listener, which is what needed a CA trust bundle
 * (`NODE_EXTRA_CA_CERTS`) that decayed every time the proxy's data volume was
 * recreated. With `OPENID_INTERNAL_URL` set, discovery, token, JWKS and
 * userinfo go to the internal URL instead, carrying `X-Forwarded-Proto/Host`
 * for the public issuer — Authelia derives its issuer, and the `iss` of what
 * it mints, from those headers, and answers nothing without them. The browser
 * still gets the public authorization and logout endpoints.
 *
 * Mirrors the gateway's `OIDCClient` back-channel, so both halves of the stack
 * follow one rule (deployment re-architecture report, §2).
 */
import type { CustomFetch, ServerMetadata } from "openid-client";

export function forwardedHeaders(providerUrl: string): Record<string, string> {
	const url = new URL(providerUrl);
	return { "x-forwarded-proto": url.protocol.replace(/:$/, ""), "x-forwarded-host": url.host };
}

/** Move an endpoint under the public issuer onto the internal base; leave others alone. */
export function toInternal(
	endpoint: string | undefined,
	providerUrl: string,
	internalUrl: string
): string | undefined {
	const publicBase = providerUrl.replace(/\/+$/, "");
	const internalBase = internalUrl.replace(/\/+$/, "");
	if (!endpoint || !endpoint.startsWith(publicBase)) return endpoint;
	return internalBase + endpoint.slice(publicBase.length);
}

/**
 * Discovery through the internal URL, with back-channel endpoints rewritten.
 *
 * Throws when the IdP answers with an issuer other than the public one — the
 * forwarded headers were ignored, and every login would otherwise fail later
 * with a token error that names the wrong cause.
 */
export async function discoverViaInternal(
	providerUrl: string,
	internalUrl: string,
	fetchImpl: typeof fetch = fetch
): Promise<ServerMetadata> {
	const base = internalUrl.replace(/\/+$/, "");
	const response = await fetchImpl(`${base}/.well-known/openid-configuration`, {
		headers: forwardedHeaders(providerUrl),
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) {
		throw new Error(`OIDC discovery via ${base} failed: HTTP ${response.status}`, {
			cause: response,
		});
	}
	const document = (await response.json()) as ServerMetadata;
	if (String(document.issuer).replace(/\/+$/, "") !== providerUrl.replace(/\/+$/, "")) {
		throw new Error(
			`OIDC discovery via ${base} reports issuer ${document.issuer}, not ${providerUrl}: ` +
				"the identity provider did not honour X-Forwarded-Host/Proto"
		);
	}
	return {
		...document,
		token_endpoint: toInternal(document.token_endpoint, providerUrl, internalUrl),
		jwks_uri: toInternal(document.jwks_uri, providerUrl, internalUrl),
		userinfo_endpoint: toInternal(document.userinfo_endpoint, providerUrl, internalUrl),
		introspection_endpoint: toInternal(
			document.introspection_endpoint as string | undefined,
			providerUrl,
			internalUrl
		),
		revocation_endpoint: toInternal(
			document.revocation_endpoint as string | undefined,
			providerUrl,
			internalUrl
		),
	};
}

/**
 * Whether the provider refused a refresh token: `invalid_grant`, or the 500 `server_error` it
 * answers for a chain it has revoked. openid-client reads error bodies on 4xx only, so that one
 * arrives as the response itself. Nothing else is a verdict on a sign-in.
 */
export async function isRefusal(err: unknown): Promise<boolean> {
	const { error, cause } = (err ?? {}) as { error?: unknown; cause?: unknown };
	if (error === "invalid_grant") return true;
	if (!(cause instanceof Response) || cause.status !== 500) return false;
	const body = await cause
		.clone()
		.json()
		.catch(() => null);
	return body?.error === "server_error";
}

const UNREACHABLE_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
	"OAUTH_TIMEOUT",
]);

/**
 * Whether a request to the identity provider failed because it could not be reached: no connection,
 * no answer in time, or a 5xx. A refused certificate, a wrong issuer or a 4xx is a configuration
 * error and answers false.
 */
export function isProviderUnreachable(err: unknown): boolean {
	for (let at = err, depth = 0; at && depth < 5; depth++) {
		if (at instanceof Response) return at.status >= 500;
		const { name, code, cause } = at as { name?: string; code?: string; cause?: unknown };
		if (name === "TimeoutError" || (code && UNREACHABLE_CODES.has(code))) return true;
		at = cause;
	}
	return false;
}

/** How long one request to the identity provider may take (openid-client 5 gave up after 3.5 s; a slow IdP was seen taking 6-9 s for discovery). */
export const OIDC_REQUEST_TIMEOUT_MS = 15_000;

/**
 * The fetch openid-client makes every request through (`config[customFetch]`): discovery, token,
 * JWKS, userinfo and revocation alike.
 *
 * - Every request is capped at {@link OIDC_REQUEST_TIMEOUT_MS}, together with whatever signal the
 *   library already set.
 * - With `providerUrl` given (the back-channel is in use), the forwarded headers are added to each
 *   request, over the library's own headers, so the Authorization header and the rest survive.
 */
export function oidcFetch(
	providerUrl?: string,
	fetchImpl: typeof fetch = (...args) => fetch(...args)
): CustomFetch {
	const extra = providerUrl ? forwardedHeaders(providerUrl) : {};
	return (url, options) => {
		const timeout = AbortSignal.timeout(OIDC_REQUEST_TIMEOUT_MS);
		return fetchImpl(url, {
			...options,
			headers: { ...options.headers, ...extra },
			signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
		} as RequestInit);
	};
}
