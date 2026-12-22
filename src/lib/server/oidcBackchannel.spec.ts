import { afterEach, describe, expect, it, vi } from "vitest";
import {
	discoverViaInternal,
	forwardedHeaders,
	OIDC_REQUEST_TIMEOUT_MS,
	oidcFetch,
	toInternal,
} from "./oidcBackchannel";

const PUBLIC = "https://llm.example.org/authelia";
const INTERNAL = "http://authelia:9091/authelia";

function fakeIdp(honour = true) {
	const seen: Array<{ url: string; headers: Record<string, string> }> = [];
	const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		seen.push({ url: String(input), headers });
		const issuer =
			honour && headers["x-forwarded-host"]
				? `${headers["x-forwarded-proto"]}://${headers["x-forwarded-host"]}/authelia`
				: INTERNAL;
		return new Response(
			JSON.stringify({
				issuer,
				authorization_endpoint: `${issuer}/api/oidc/authorization`,
				token_endpoint: `${issuer}/api/oidc/token`,
				jwks_uri: `${issuer}/jwks.json`,
				userinfo_endpoint: `${issuer}/api/oidc/userinfo`,
				end_session_endpoint: `${issuer}/logout`,
			}),
			{ status: 200, headers: { "content-type": "application/json" } }
		);
	}) as typeof fetch;
	return { impl, seen };
}

describe("oidcBackchannel", () => {
	it("names the public origin in forwarded headers, port included", () => {
		expect(forwardedHeaders("https://10.0.0.5:18443/authelia")).toEqual({
			"x-forwarded-proto": "https",
			"x-forwarded-host": "10.0.0.5:18443",
		});
	});

	it("only rewrites endpoints under the public issuer", () => {
		expect(toInternal(`${PUBLIC}/jwks.json`, PUBLIC, INTERNAL)).toBe(`${INTERNAL}/jwks.json`);
		expect(toInternal("https://cdn.example.net/keys", PUBLIC, INTERNAL)).toBe(
			"https://cdn.example.net/keys"
		);
		expect(toInternal(undefined, PUBLIC, INTERNAL)).toBeUndefined();
	});

	it("discovers through the internal URL and keeps browser endpoints public", async () => {
		const idp = fakeIdp();
		const metadata = await discoverViaInternal(PUBLIC, INTERNAL, idp.impl);
		expect(idp.seen[0].url).toBe(`${INTERNAL}/.well-known/openid-configuration`);
		expect(idp.seen[0].headers["x-forwarded-host"]).toBe("llm.example.org");
		expect(metadata.issuer).toBe(PUBLIC);
		expect(metadata.token_endpoint).toBe(`${INTERNAL}/api/oidc/token`);
		expect(metadata.jwks_uri).toBe(`${INTERNAL}/jwks.json`);
		expect(metadata.userinfo_endpoint).toBe(`${INTERNAL}/api/oidc/userinfo`);
		expect(metadata.authorization_endpoint).toBe(`${PUBLIC}/api/oidc/authorization`);
		expect(metadata.end_session_endpoint).toBe(`${PUBLIC}/logout`);
	});

	it("names ignored forwarded headers as the cause", async () => {
		await expect(discoverViaInternal(PUBLIC, INTERNAL, fakeIdp(false).impl)).rejects.toThrow(
			/did not honour X-Forwarded/
		);
	});
});

describe("oidcFetch", () => {
	afterEach(() => vi.restoreAllMocks());

	function recorder() {
		const calls: Array<{ url: string; init: RequestInit }> = [];
		const impl = (async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			return new Response("{}");
		}) as unknown as typeof fetch;
		return { calls, impl };
	}

	it("adds the forwarded headers over the library's own, keeping its Authorization", async () => {
		const { calls, impl } = recorder();
		await oidcFetch(PUBLIC, impl)(`${INTERNAL}/api/oidc/token`, {
			method: "POST",
			headers: { authorization: "Basic x", accept: "application/json" },
			body: "grant_type=refresh_token",
			redirect: "manual",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(`${INTERNAL}/api/oidc/token`);
		expect(calls[0].init.method).toBe("POST");
		expect(calls[0].init.body).toBe("grant_type=refresh_token");
		expect(calls[0].init.headers).toEqual({
			authorization: "Basic x",
			accept: "application/json",
			"x-forwarded-proto": "https",
			"x-forwarded-host": "llm.example.org",
		});
	});

	it("adds no forwarded headers without a back-channel", async () => {
		const { calls, impl } = recorder();
		await oidcFetch(undefined, impl)("https://idp.example.org/jwks", {
			headers: { accept: "application/json" },
			method: "GET",
			redirect: "manual",
			body: undefined,
		});
		expect(calls[0].init.headers).toEqual({ accept: "application/json" });
	});

	it("gives each request 15 s (openid-client 5 gave 3.5 s), ending it when that passes", async () => {
		expect(OIDC_REQUEST_TIMEOUT_MS).toBe(15_000);
		const timer = new AbortController();
		const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
		const { calls, impl } = recorder();
		await oidcFetch(undefined, impl)("https://idp.example.org/token", {
			headers: {},
			method: "POST",
			redirect: "manual",
			body: undefined,
		});
		expect(spy).toHaveBeenCalledWith(15_000);
		const signal = calls[0].init.signal as AbortSignal;
		expect(signal.aborted).toBe(false);
		timer.abort(new DOMException("timed out", "TimeoutError"));
		expect(signal.aborted).toBe(true);
	});

	it("keeps the library's own signal too: aborting it ends the request", async () => {
		const own = new AbortController();
		const { calls, impl } = recorder();
		await oidcFetch(undefined, impl)("https://idp.example.org/token", {
			headers: {},
			method: "GET",
			redirect: "manual",
			body: undefined,
			signal: own.signal,
		});
		const signal = calls[0].init.signal as AbortSignal;
		expect(signal.aborted).toBe(false);
		own.abort();
		expect(signal.aborted).toBe(true);
	});
});
