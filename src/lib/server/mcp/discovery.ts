/**
 * Asking a remote MCP server how it authenticates (ADR 0064).
 *
 * This replaces deciding it by string-matching an error message for
 * "unauthorized", "forbidden", "401" or "403", which is what
 * `api/mcp/health` did and which cannot tell an authorization server from a
 * typo. The protocol has an answer: a 401 carries `WWW-Authenticate` naming
 * the resource metadata, that document names the authorization servers, and
 * each of those publishes its own metadata.
 *
 * Three things worth knowing before changing it.
 *
 * **A 200 means no OAuth, and that is a real answer.** A server on a private
 * network or a public one authenticates nothing, and saying so is different
 * from "we have not looked", which is a missing `probedAt`. The exception is a
 * server known to challenge only when a tool is called (`providerQuirks.ts`).
 *
 * **`resource` is not optional.** RFC 8707's indicator is what stops a token
 * minted for one MCP server being replayed at another, and the MCP spec
 * requires it. The value comes from the protected-resource document rather
 * than being assembled from the URL, because the server is the authority on
 * its own name.
 *
 * **PKCE S256 is required, not preferred.** We are a confidential-ish client
 * with a redirect on a real origin, but the flow still runs through a browser
 * we do not control, and `plain` is a downgrade with no upside. A server
 * offering only `plain` is refused with a reason rather than silently
 * accepted.
 */

import { logger } from "#lib/server/logger.ts";
import { mcpFetch, ssrfSafeFetch } from "#lib/server/urlSafety.ts";
import { challengesOnlyToolCalls, supportsUnlistedS256 } from "./providerQuirks";

export interface DiscoveredOAuth {
	issuer: string;
	authorizationEndpoint: string;
	tokenEndpoint: string;
	registrationEndpoint?: string;
	revocationEndpoint?: string;
	scopesSupported?: string[];
	resource: string;
	supportsS256: boolean;
}

export type Probe =
	| { auth: "none" }
	| { auth: "oauth"; oauth: DiscoveredOAuth }
	| { auth: "unknown"; reason: string };

/** Browser-ish, because some providers filter on the agent. */
const AGENT = "Mozilla/5.0 (compatible; Cerea MCP client)";

async function json(
	url: string,
	fetcher: typeof ssrfSafeFetch = ssrfSafeFetch
): Promise<Record<string, unknown> | null> {
	return (await fetchJson(url, fetcher)).body;
}

/** `absent` is a plain 404: the address answers and there is nothing there, unlike a failure. */
async function fetchJson(
	url: string,
	fetcher: typeof ssrfSafeFetch
): Promise<{ body: Record<string, unknown> | null; absent: boolean }> {
	try {
		const response = await fetcher(url, {
			headers: { accept: "application/json", "user-agent": AGENT },
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok) return { body: null, absent: response.status === 404 };
		return { body: (await response.json()) as Record<string, unknown>, absent: false };
	} catch {
		return { body: null, absent: false };
	}
}

/**
 * The metadata URL a 401 points at, per RFC 9728.
 *
 * `WWW-Authenticate: Bearer resource_metadata="https://..."`. Parsed rather
 * than assumed, because a server is allowed to host it anywhere. Without it,
 * the RFC's own address (the well-known segment before the endpoint's path),
 * then the bare one many servers use.
 */
function resourceMetadataUrls(header: string | null, endpoint: string): string[] {
	const named = header?.match(/resource_metadata="([^"]+)"/i);
	if (named) return [named[1]];
	const url = new URL(endpoint);
	const base = `${url.origin}/.well-known/oauth-protected-resource`;
	const path = url.pathname.replace(/\/$/, "");
	return path ? [`${base}${path}`, base] : [base];
}

/**
 * Both spellings of the authorization server metadata path.
 *
 * RFC 8414 inserts the well-known segment *before* any path on the issuer,
 * which is the spelling implementations most often get wrong; OpenID
 * Connect's discovery appends it instead. Trying both is two requests in the
 * uncommon case and removes a class of failure that presents as "no OAuth
 * here".
 */
function metadataUrls(issuer: string): string[] {
	const url = new URL(issuer);
	const path = url.pathname.replace(/\/$/, "");
	return [
		`${url.origin}/.well-known/oauth-authorization-server${path}`,
		`${issuer.replace(/\/$/, "")}/.well-known/oauth-authorization-server`,
		`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
	];
}

/** Ask one MCP endpoint what it wants. */
export async function probe(endpoint: string): Promise<Probe> {
	let response: Response;
	try {
		// An empty POST is enough: an MCP server answers 401 before it cares
		// that the body is not a JSON-RPC message, and a GET is not part of
		// the streamable-HTTP transport.
		// `mcpFetch`, the guard the MCP transports use, so a probe reaches the
		// same servers a connection does — a local one only in development,
		// under `MCP_ALLOW_INSECURE_URLS`. Authorization servers below stay on
		// the plain guard: they are not MCP servers.
		response = await mcpFetch(endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"user-agent": AGENT,
			},
			body: "{}",
			signal: AbortSignal.timeout(15_000),
		});
	} catch (err) {
		return {
			auth: "unknown",
			reason: err instanceof Error ? err.message : "the server could not be reached",
		};
	}

	const challenged = response.status === 401 || response.status === 403;
	if (!challenged && !challengesOnlyToolCalls(endpoint)) {
		// Anything that is not a challenge means no OAuth in front of it. A 400
		// or a 500 is included on purpose: it is what a reachable MCP server may
		// say to an empty body, which is exactly the "no auth" case.
		return { auth: "none" };
	}

	const documents = resourceMetadataUrls(response.headers.get("www-authenticate"), endpoint);
	let resourceDoc: Record<string, unknown> | null = null;
	let absent = true;
	for (const candidate of documents) {
		const found = await fetchJson(candidate, mcpFetch);
		absent &&= found.absent;
		// Some servers answer any address with a document of their own: keep
		// looking for one that names an authorization server.
		resourceDoc = found.body ?? resourceDoc;
		if (Array.isArray(found.body?.authorization_servers)) break;
	}
	if (!resourceDoc) {
		if (!challenged && absent) return { auth: "none" };
		if (!challenged) {
			// Not "none": that would turn a working connector into one without a
			// sign-in because of one failed request.
			return { auth: "unknown", reason: "its sign-in details could not be read. Try again." };
		}
		return {
			auth: "unknown",
			// Most often a server that takes an API key or bearer token rather
			// than OAuth — which answers exactly like this — so the reason says
			// what to do about it, not only what is missing.
			reason: `it asks for authentication but offers no OAuth sign-in (no resource metadata at ${documents.join(" or ")}). If it takes an API key or token, edit the connector and add it.`,
		};
	}

	const servers = resourceDoc.authorization_servers;
	const issuer = Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : null;
	if (!issuer) {
		return { auth: "unknown", reason: "its resource metadata names no authorization server" };
	}

	let meta: Record<string, unknown> | null = null;
	for (const candidate of metadataUrls(issuer)) {
		meta = await json(candidate);
		if (meta) break;
	}
	if (!meta) {
		return { auth: "unknown", reason: `${issuer} publishes no authorization server metadata` };
	}

	const authorizationEndpoint = meta.authorization_endpoint;
	const tokenEndpoint = meta.token_endpoint;
	if (typeof authorizationEndpoint !== "string" || typeof tokenEndpoint !== "string") {
		return { auth: "unknown", reason: `${issuer} publishes no authorization or token endpoint` };
	}

	const methods = Array.isArray(meta.code_challenge_methods_supported)
		? meta.code_challenge_methods_supported.map(String)
		: [];
	const supportsS256 = methods.includes("S256") || supportsUnlistedS256(issuer);
	if (!supportsS256) {
		return {
			auth: "unknown",
			reason: `${issuer} does not offer PKCE S256, and this client will not use 'plain'`,
		};
	}

	const resource =
		typeof resourceDoc.resource === "string" ? resourceDoc.resource : new URL(endpoint).origin;

	logger.info(
		{ endpoint, issuer, registration: Boolean(meta.registration_endpoint) },
		"mcp_oauth_discovered"
	);

	return {
		auth: "oauth",
		oauth: {
			// Entra's shared metadata names `.../{tenantid}/v2.0`, a template and not an address.
			issuer: typeof meta.issuer === "string" && !meta.issuer.includes("{") ? meta.issuer : issuer,
			authorizationEndpoint,
			tokenEndpoint,
			registrationEndpoint:
				typeof meta.registration_endpoint === "string" ? meta.registration_endpoint : undefined,
			revocationEndpoint:
				typeof meta.revocation_endpoint === "string" ? meta.revocation_endpoint : undefined,
			scopesSupported: Array.isArray(resourceDoc.scopes_supported)
				? resourceDoc.scopes_supported.map(String)
				: Array.isArray(meta.scopes_supported)
					? meta.scopes_supported.map(String)
					: undefined,
			resource,
			supportsS256,
		},
	};
}
