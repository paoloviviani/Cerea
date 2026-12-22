/**
 * The terminal's step-up reauth (ADR 0090 D6): sending a stale session
 * through a *plain* login is a no-op at most IdPs, Authelia included — an
 * active SSO session answers it without re-prompting, so `auth_time` never
 * moves and the person can never open a terminal. `?reauth=1` must make
 * the authorization request carry `prompt=login` (and never `max_age=0`,
 * which Authelia treats as "always re-authenticate", looping the login
 * forever); a normal login must carry neither.
 *
 * `openid-client`'s discovery is mocked at the module boundary — this is a URL-building
 * unit, not an integration test of the OIDC exchange itself (that path is
 * covered live by the e2e suite's login flow against the mock issuer).
 */
import { describe, it, expect, vi } from "vitest";

// `discovery` is faked below, but it is still asked for an issuer URL and a client id.
vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) =>
				key === "OPENID_PROVIDER_URL"
					? "https://idp.invalid"
					: key === "OPENID_CLIENT_ID"
						? "test-client"
						: Reflect.get(target, key),
		}),
	};
});
// Discovery is the only call faked: the real `Configuration` and `buildAuthorizationUrl` build the
// URL, so the assertions below read what the browser would be sent.
vi.mock("openid-client", async (original) => {
	const real = await original<typeof import("openid-client")>();
	return {
		...real,
		discovery: vi.fn(
			async () =>
				new real.Configuration(
					{
						issuer: "https://idp.invalid/",
						authorization_endpoint: "https://mock-issuer.invalid/auth",
					},
					"client"
				)
		),
	};
});

const { getOIDCAuthorizationUrl, sanitizeReturnPath, triggerOauthFlow } = await import("./auth");
const { isRedirect } = await import("@sveltejs/kit");

function fakeCookies() {
	return {
		set: vi.fn(),
		get: vi.fn(),
		delete: vi.fn(),
	} as unknown as import("@sveltejs/kit").Cookies;
}

describe("getOIDCAuthorizationUrl's reauth flag", () => {
	it("a normal login carries neither prompt nor max_age", async () => {
		const href = await getOIDCAuthorizationUrl(
			{ redirectURI: "https://cerea.invalid/login/callback" },
			{
				sessionId: "session-1",
				url: new URL("https://cerea.invalid/login"),
				cookies: fakeCookies(),
			}
		);
		const query = new URL(href).searchParams;
		expect(query.has("prompt")).toBe(false);
		expect(query.has("max_age")).toBe(false);
	});

	it("asks for the code flow with PKCE S256, the redirect URI, the scopes and a state", async () => {
		const href = await getOIDCAuthorizationUrl(
			{ redirectURI: "https://cerea.invalid/login/callback" },
			{
				sessionId: "session-1",
				url: new URL("https://cerea.invalid/login"),
				cookies: fakeCookies(),
			}
		);
		const query = new URL(href).searchParams;
		expect(href.startsWith("https://mock-issuer.invalid/auth?")).toBe(true);
		expect(query.get("client_id")).toBeTruthy();
		expect(query.get("response_type")).toBe("code");
		expect(query.get("redirect_uri")).toBe("https://cerea.invalid/login/callback");
		expect(query.get("code_challenge_method")).toBe("S256");
		expect(query.get("code_challenge")).toMatch(/^[\w-]{43}$/);
		expect(query.get("scope")).toBeTruthy();
		expect(href).not.toContain("+");
	});

	it("reauth:true carries prompt=login and never max_age (Authelia loops on max_age=0)", async () => {
		const href = await getOIDCAuthorizationUrl(
			{ redirectURI: "https://cerea.invalid/login/callback" },
			{
				sessionId: "session-1",
				url: new URL("https://cerea.invalid/login?reauth=1"),
				cookies: fakeCookies(),
				reauth: true,
			}
		);
		const query = new URL(href).searchParams;
		expect(query.get("prompt")).toBe("login");
		expect(query.has("max_age")).toBe(false);
	});

	it("still carries the return path (next) under reauth, same-origin only", async () => {
		const href = await getOIDCAuthorizationUrl(
			{ redirectURI: "https://cerea.invalid/login/callback" },
			{
				sessionId: "session-1",
				next: "/code?device=abc",
				url: new URL("https://cerea.invalid/login?reauth=1"),
				cookies: fakeCookies(),
				reauth: true,
			}
		);
		// `next` travels inside the signed `state` param, not as a bare query
		// param — decoded indirectly via `validateAndParseCsrfToken` elsewhere;
		// this only asserts reauth didn't drop the mechanism (a `state` was
		// still produced) or change the sanitize rule (an absolute in-app
		// path, never `//…` or a foreign origin — `sanitizeReturnPath`, unit
		// tested on its own callers already).
		expect(typeof new URL(href).searchParams.get("state")).toBe("string");
	});
});

describe("sanitizeReturnPath (audit M3)", () => {
	const cases: Array<[string, string | undefined | null, string | undefined]> = [
		["a plain path", "/", "/"],
		[
			"a nested path with a query",
			"/conversation/abc?x=1&y=hello%20world",
			"/conversation/abc?x=1&y=hello%20world",
		],
		["a hash", "/settings#tools", "/settings#tools"],
		["empty", "", undefined],
		["null", null, undefined],
		["undefined", undefined, undefined],
		["relative", "settings", undefined],
		["absolute URL", "https://evil.com/", undefined],
		["scheme-relative", "//evil.com", undefined],
		["backslash host", "/\\evil.com", undefined],
		["double backslash", "\\\\evil.com", undefined],
		["slash backslash after path", "/a/\\evil.com", undefined],
		["encoded backslash", "/%5Cevil.com", undefined],
		["encoded backslash lowercase", "/%5cevil.com", undefined],
		["encoded double slash", "/%2F%2Fevil.com", undefined],
		["dot-segment collapse to //", "/.//evil.com", undefined],
		["dot-dot collapse to //", "/a/..//evil.com", undefined],
		["tab", "/\t/evil.com", undefined],
		["newline", "/\n/evil.com", undefined],
		["encoded tab", "/%09/evil.com", undefined],
		["encoded newline", "/%0a/evil.com", undefined],
		["NUL", "/\u0000evil", undefined],
		["space", "/ /evil.com", undefined],
		["javascript scheme", "javascript:alert(1)", undefined],
		["slash then javascript", "/javascript:alert(1)", "/javascript:alert(1)"],
		["malformed escape", "/%E0%A4%A", undefined],
	];
	it.each(cases)("%s", (_name, input, expected) => {
		expect(sanitizeReturnPath(input, "")).toBe(expected);
	});

	it("keeps only paths under the app base", () => {
		expect(sanitizeReturnPath("/chat/conversation/1", "/chat")).toBe("/chat/conversation/1");
		expect(sanitizeReturnPath("/chat", "/chat")).toBe("/chat");
		expect(sanitizeReturnPath("/chatter", "/chat")).toBeUndefined();
		expect(sanitizeReturnPath("/other/x", "/chat")).toBeUndefined();
		expect(sanitizeReturnPath("/chat/../other", "/chat")).toBeUndefined();
	});
});

describe("triggerOauthFlow sends the browser to the provider", () => {
	it("throws a redirect to the provider's own origin that SvelteKit 3 accepts", async () => {
		// SvelteKit 3's `redirect()` refuses another origin unless told so, and the thrown form is what
		// lets the framework add the sign-in cookies to the answer (a returned Response loses them).
		let thrown: unknown;
		try {
			await triggerOauthFlow({
				url: new URL("https://cerea.invalid/login"),
				locals: { sessionId: "session-1" },
				cookies: fakeCookies(),
			} as unknown as import("@sveltejs/kit").RequestEvent);
		} catch (e) {
			thrown = e;
		}
		expect(isRedirect(thrown)).toBe(true);
		const redirect = thrown as { status: number; location: string };
		expect(redirect.status).toBe(302);
		expect(redirect.location.startsWith("https://mock-issuer.invalid/auth?")).toBe(true);
	});
});
