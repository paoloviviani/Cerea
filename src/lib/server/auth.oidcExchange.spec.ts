/**
 * The OIDC exchange end to end against a fake identity provider (openid-client 6): discovery, the
 * code exchange, a refresh and userinfo all go through the global `fetch`, which is stubbed to
 * answer as the provider would, with ID tokens signed by a locally generated key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const cfg = vi.hoisted(() => ({ values: {} as Record<string, string> }));

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) =>
				typeof key === "string" && key in cfg.values ? cfg.values[key] : Reflect.get(target, key),
		}),
	};
});

vi.mock("#lib/server/database.ts", () => ({ collections: {} }));

const ISSUER = "https://idp.test/realm";
const CLIENT_ID = "app-1.0";
const REDIRECT = "https://cerea.test/login/callback";

interface Seen {
	url: string;
	headers: Headers;
	body: URLSearchParams;
}

const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };

async function idToken(
	claims: { iss?: string; aud?: string; sub?: string; exp?: number } = {}
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	return await new SignJWT({ sub: claims.sub ?? "user-1" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(claims.iss ?? ISSUER)
		.setAudience(claims.aud ?? CLIENT_ID)
		.setIssuedAt(now)
		.setExpirationTime(claims.exp ?? now + 300)
		.sign(privateKey);
}

let requests: Seen[];
let tokenResponse: () => Promise<Record<string, unknown>>;
let userinfoSub: string;
let discoveredIssuer: string;
let authMethods: string[] | undefined;

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function fakeIdp(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const url = String(input instanceof Request ? input.url : input);
	const headers = new Headers(init?.headers);
	const body = new URLSearchParams(
		init?.body instanceof URLSearchParams || typeof init?.body === "string" ? init.body : ""
	);
	requests.push({ url, headers, body });
	if (url.endsWith("/.well-known/openid-configuration")) {
		return json({
			issuer: discoveredIssuer,
			authorization_endpoint: `${ISSUER}/auth`,
			token_endpoint: `${ISSUER}/token`,
			jwks_uri: `${ISSUER}/jwks`,
			userinfo_endpoint: `${ISSUER}/userinfo`,
			id_token_signing_alg_values_supported: ["RS256"],
			...(authMethods ? { token_endpoint_auth_methods_supported: authMethods } : {}),
		});
	}
	if (url === `${ISSUER}/token`) return json(await tokenResponse());
	if (url === `${ISSUER}/jwks`) return json({ keys: [jwk] });
	if (url === `${ISSUER}/userinfo`) return json({ sub: userinfoSub, email: "u@example.test" });
	return json({ error: "not_found" }, 404);
}

async function load(overrides: Record<string, string> = {}): Promise<typeof import("./auth")> {
	cfg.values = {
		OPENID_PROVIDER_URL: ISSUER,
		OPENID_CLIENT_ID: CLIENT_ID,
		OPENID_CLIENT_SECRET: "p@ss word*",
		OPENID_INTERNAL_URL: "",
		...overrides,
	};
	vi.resetModules();
	return await import("./auth");
}

const settings = { redirectURI: REDIRECT };
const url = new URL("https://cerea.test/login");
const tokenRequests = () => requests.filter((r) => r.url === `${ISSUER}/token`);

function okResponse(extra: Record<string, unknown> = {}) {
	return async () => ({
		access_token: "at-1",
		token_type: "Bearer",
		refresh_token: "rt-1",
		expires_in: 300,
		id_token: await idToken(),
		...extra,
	});
}

beforeEach(() => {
	requests = [];
	userinfoSub = "user-1";
	discoveredIssuer = ISSUER;
	authMethods = undefined;
	tokenResponse = okResponse();
	vi.stubGlobal("fetch", vi.fn(fakeIdp));
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("authorization code exchange", () => {
	it("accepts a valid answer, and sends the code, verifier, redirect and Basic header", async () => {
		const { getOIDCUserData } = await load();
		const { token, userData } = await getOIDCUserData(
			settings,
			"code-1",
			"verifier-1",
			undefined,
			url
		);
		expect(token.claims().sub).toBe("user-1");
		expect(token.access_token).toBe("at-1");
		expect(userData.sub).toBe("user-1");
		const [request] = tokenRequests();
		expect(request.body.get("grant_type")).toBe("authorization_code");
		expect(request.body.get("code")).toBe("code-1");
		expect(request.body.get("code_verifier")).toBe("verifier-1");
		expect(request.body.get("redirect_uri")).toBe(REDIRECT);
		// RFC 6749 2.3.1: both parts form-urlencoded, then base64: `-_.!~*'()` are escaped too.
		expect(request.headers.get("authorization")).toBe(
			`Basic ${Buffer.from("app%2D1%2E0:p%40ss+word%2A").toString("base64")}`
		);
		expect(request.headers.get("authorization")).toBe("Basic YXBwJTJEMSUyRTA6cCU0MHNzK3dvcmQlMkE=");
	});

	it("refuses an ID token from another issuer", async () => {
		tokenResponse = async () => ({
			...(await okResponse()()),
			id_token: await idToken({ iss: "https://evil.test" }),
		});
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", undefined, url)).rejects.toThrow();
	});

	it("refuses an ID token for another audience", async () => {
		tokenResponse = async () => ({
			...(await okResponse()()),
			id_token: await idToken({ aud: "other-client" }),
		});
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", undefined, url)).rejects.toThrow();
	});

	it("refuses an expired ID token", async () => {
		tokenResponse = async () => ({
			...(await okResponse()()),
			id_token: await idToken({ exp: Math.floor(Date.now() / 1000) - 600 }),
		});
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", undefined, url)).rejects.toThrow();
	});

	it("refuses an answer with no ID token", async () => {
		tokenResponse = async () => {
			const response = await okResponse()();
			delete (response as { id_token?: string }).id_token;
			return response;
		};
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", undefined, url)).rejects.toThrow();
		// Nothing was asked of userinfo for a login that failed.
		expect(requests.some((r) => r.url === `${ISSUER}/userinfo`)).toBe(false);
	});

	it("refuses a callback whose iss parameter is not the issuer", async () => {
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", "https://evil.test", url)).rejects.toThrow();
		expect(tokenRequests()).toHaveLength(0);
	});

	it("accepts a callback whose iss parameter is the issuer", async () => {
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", ISSUER, url)).resolves.toBeTruthy();
	});

	it("refuses userinfo for another subject than the ID token's", async () => {
		userinfoSub = "someone-else";
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", undefined, url)).rejects.toThrow();
	});
});

describe("refresh and userinfo", () => {
	it("refreshes, and reads an ID token that is returned", async () => {
		const { refreshOAuthToken } = await load();
		const token = await refreshOAuthToken(settings, "rt-0", url);
		expect(token?.access_token).toBe("at-1");
		expect(token?.claims().sub).toBe("user-1");
		const [request] = tokenRequests();
		expect(request.body.get("grant_type")).toBe("refresh_token");
		expect(request.body.get("refresh_token")).toBe("rt-0");
	});

	it("refreshes when no ID token comes back", async () => {
		tokenResponse = async () => {
			const response = await okResponse()();
			delete (response as { id_token?: string }).id_token;
			return response;
		};
		const { refreshOAuthToken } = await load();
		const token = await refreshOAuthToken(settings, "rt-0", url);
		expect(token?.access_token).toBe("at-1");
		expect(() => token?.claims()).toThrow();
	});

	it("refuses a refreshed ID token from another issuer", async () => {
		tokenResponse = async () => ({
			...(await okResponse()()),
			id_token: await idToken({ iss: "https://evil.test" }),
		});
		const { refreshOAuthToken } = await load();
		await expect(refreshOAuthToken(settings, "rt-0", url)).rejects.toThrow();
	});

	it("reads userinfo for a bearer token", async () => {
		const { getOIDCUserFromToken } = await load();
		const info = await getOIDCUserFromToken(settings, "at-9", url);
		expect(info.sub).toBe("user-1");
		const call = requests.find((r) => r.url === `${ISSUER}/userinfo`);
		expect(call?.headers.get("authorization")).toBe("Bearer at-9");
	});
});

describe("discovery and the issuer's trailing slash", () => {
	it("a configured slash the provider does not have", async () => {
		const { getOIDCUserData } = await load({ OPENID_PROVIDER_URL: `${ISSUER}/` });
		await expect(getOIDCUserData(settings, "c", "v", undefined, url)).resolves.toBeTruthy();
		expect(requests[0].url).toBe(`${ISSUER}/.well-known/openid-configuration`);
	});

	it("a slash the provider has and the configuration does not", async () => {
		discoveredIssuer = `${ISSUER}/`;
		tokenResponse = async () => ({
			...(await okResponse()()),
			id_token: await idToken({ iss: `${ISSUER}/` }),
		});
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", undefined, url)).resolves.toBeTruthy();
		expect(requests[0].url).toBe(`${ISSUER}/.well-known/openid-configuration`);
	});

	it("still refuses a provider that reports another issuer", async () => {
		discoveredIssuer = "https://other.test";
		const { getOIDCUserData } = await load();
		await expect(getOIDCUserData(settings, "c", "v", undefined, url)).rejects.toThrow(/issuer/);
	});
});

describe("client authentication without a secret", () => {
	it("Basic sends the client id and an empty password", async () => {
		const { getOIDCUserData } = await load({ OPENID_CLIENT_SECRET: "" });
		await getOIDCUserData(settings, "c", "v", undefined, url);
		const [request] = tokenRequests();
		expect(request.headers.get("authorization")).toBe(
			`Basic ${Buffer.from("app%2D1%2E0:").toString("base64")}`
		);
	});

	it("client_secret_post sends the client id and an empty secret in the body", async () => {
		authMethods = ["client_secret_post"];
		const { getOIDCUserData } = await load({ OPENID_CLIENT_SECRET: "" });
		await getOIDCUserData(settings, "c", "v", undefined, url);
		const [request] = tokenRequests();
		expect(request.headers.has("authorization")).toBe(false);
		expect(request.body.get("client_id")).toBe(CLIENT_ID);
		expect(request.body.get("client_secret")).toBe("");
	});

	it("client_secret_post with a secret sends it in the body", async () => {
		authMethods = ["client_secret_post"];
		const { getOIDCUserData } = await load();
		await getOIDCUserData(settings, "c", "v", undefined, url);
		const [request] = tokenRequests();
		expect(request.headers.has("authorization")).toBe(false);
		expect(request.body.get("client_secret")).toBe("p@ss word*");
	});
});

describe("authorization URL", () => {
	it("puts the redirect URI in as the token request will, and %20 only in the query", async () => {
		const { getOIDCAuthorizationUrl } = await load({ OPENID_SCOPES: "openid profile" });
		const cookies = {
			set: vi.fn(),
			get: vi.fn(),
			delete: vi.fn(),
		} as unknown as import("@sveltejs/kit").Cookies;
		const href = await getOIDCAuthorizationUrl(
			{ redirectURI: "https://CEREA.test:443/login/callback" },
			{ sessionId: "s", url, cookies }
		);
		expect(new URL(href).searchParams.get("redirect_uri")).toBe(REDIRECT);
		expect(href).not.toContain("+");
	});
});
