/**
 * Where an authorization server's own habits are handled, so `oauth.ts` stays
 * the protocol and not a list of vendors.
 *
 * `oauth.ts` maps these onto the MCP SDK's provider hooks: `sendsResource`
 * decides what `validateResourceURL` returns, and `authorizationParams` are put
 * on the authorization URL before the redirect.
 *
 * Only add a rule here for a provider that breaks without it, with the reason.
 */

/** The hosts Google signs people in and issues tokens on. */
const GOOGLE_HOSTS = new Set(["accounts.google.com", "oauth2.googleapis.com"]);

/** Whether an OAuth endpoint or issuer URL belongs to Google. */
export function isGoogle(url: string | undefined): boolean {
	if (!url) return false;
	try {
		return GOOGLE_HOSTS.has(new URL(url).hostname);
	} catch {
		return false;
	}
}

/** The hosts Microsoft Entra ID signs people in on: the public cloud, US Government and China. */
const ENTRA_HOSTS = new Set([
	"login.microsoftonline.com",
	"login.microsoftonline.us",
	"login.partner.microsoftonline.cn",
]);

/** Whether an OAuth endpoint or issuer URL belongs to Microsoft Entra ID. */
export function isEntra(url: string | undefined): boolean {
	if (!url) return false;
	try {
		return ENTRA_HOSTS.has(new URL(url).hostname);
	} catch {
		return false;
	}
}

/**
 * Whether this MCP server wants a sign-in without saying so to an anonymous
 * request.
 *
 * Google's servers list their tools to anybody and answer 401 only when a tool
 * is called, so the lack of a challenge means nothing there: their published
 * resource metadata is what says a sign-in is needed. Not a rule for every
 * server, because some publish that metadata and still work without an account.
 */
export function challengesOnlyToolCalls(endpoint: string): boolean {
	try {
		return new URL(endpoint).hostname.endsWith(".googleapis.com");
	} catch {
		return false;
	}
}

/**
 * Whether an authorization server supports PKCE S256 although its metadata does
 * not say so. Entra ID does, and leaves `code_challenge_methods_supported` out:
 * https://learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow
 */
export function supportsUnlistedS256(issuer: string): boolean {
	return isEntra(issuer);
}

/**
 * Extra authorization-request parameters a provider needs.
 *
 * Google issues a refresh token only when asked for `access_type=offline`, and
 * reliably only with `prompt=consent` (without it, a second consent for the
 * same client returns no refresh token). Without both, a Google connection
 * stops working after about an hour, when the access token expires.
 */
export function authorizationParams(oauth: {
	issuer?: string;
	authorizationEndpoint: string;
}): Record<string, string> {
	if (isGoogle(oauth.authorizationEndpoint) || isGoogle(oauth.issuer)) {
		return { access_type: "offline", prompt: "consent" };
	}
	return {};
}

/**
 * Whether to send the RFC 8707 `resource` parameter to this authorization
 * server's endpoints.
 *
 * Google's OAuth does not implement resource indicators: its tokens are bound
 * to scopes, not to a resource, so the parameter can only be ignored or
 * rejected. Leaving it out loses nothing, and avoids a refusal we cannot test
 * from here.
 *
 * Entra ID also binds a token to its scopes, and refuses the request
 * (AADSTS9010010) when `resource` is not spelled like the prefix of the scopes,
 * which several of Microsoft's own MCP servers do not manage. Only its v2.0
 * endpoints: on the older `/oauth2/token`, `resource` is what names the audience.
 */
export function sendsResource(oauth: { issuer?: string; tokenEndpoint: string }): boolean {
	if (isGoogle(oauth.tokenEndpoint) || isGoogle(oauth.issuer)) return false;
	return !(isEntra(oauth.tokenEndpoint) && oauth.tokenEndpoint.includes("/oauth2/v2.0/"));
}

/**
 * Whether asking for `offline_access` must also ask for consent again, which is
 * what the SDK does unless told not to.
 *
 * Not at Entra ID: once an administrator has consented for the organization,
 * `prompt=consent` stops every user who may not consent themselves, and the
 * refresh token comes without it:
 * https://learn.microsoft.com/entra/identity-platform/howto-convert-app-to-be-multi-tenant
 */
export function offlineAccessNeedsConsentPrompt(oauth: { authorizationEndpoint: string }): boolean {
	return !isEntra(oauth.authorizationEndpoint);
}

/**
 * The scopes to request: the connector's own list when it has one, otherwise
 * everything the server advertises (today's behaviour). `undefined` sends none.
 */
export function requestedScopes(connector: {
	scopes?: string[];
	oauth?: { scopesSupported?: string[] };
}): string[] | undefined {
	if (connector.scopes?.length) return connector.scopes;
	return connector.oauth?.scopesSupported?.length ? connector.oauth.scopesSupported : undefined;
}

/** Split what somebody typed (spaces, commas or new lines) into distinct scope tokens. */
export function parseScopes(text: string): string[] {
	return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

/**
 * The API's "Scopes" field: text in, distinct tokens out, or a validation
 * message. An empty string is valid and means "use the advertised scopes".
 */
export function validateScopes(text: string): { scopes: string[] } | { error: string } {
	if (text.length > 4000) return { error: "Scopes are too long." };
	const scopes = parseScopes(text);
	if (scopes.length > 100) return { error: "Too many scopes (100 at most)." };
	// RFC 6749 3.3: printable ASCII except double quote and backslash.
	if (scopes.some((s) => s.length > 512 || !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(s))) {
		return { error: "A scope may only hold printable characters, and no quotes." };
	}
	return { scopes };
}
