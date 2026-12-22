import { afterEach, describe, expect, it, vi } from "vitest";
import {
	gatewayFetch,
	gatewayFetchWith,
	gatewayRequestHeaders,
	gatewayRequestId,
	perCallRequestId,
	pystinoRequestIdOf,
	withRequestId,
} from "./gatewayFetch.ts";
import { runWithRequestContext } from "./requestContext.ts";
import { withoutContentLength } from "./undiciCompat.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("gatewayRequestId", () => {
	it("is the request's own id inside a request context", () => {
		runWithRequestContext(
			() => {
				expect(gatewayRequestId()).toBe("req-1");
				expect(gatewayRequestId("run-9")).toBe("req-1");
			},
			{ requestId: "req-1" }
		);
	});
	it("is the fallback outside one, else a fresh uuid each time", () => {
		expect(gatewayRequestId("run-9")).toBe("run-9");
		const a = gatewayRequestId();
		const b = gatewayRequestId();
		expect(a).toMatch(UUID);
		expect(b).not.toBe(a);
	});
	it("builds the header", () => {
		runWithRequestContext(
			() => expect(gatewayRequestHeaders()["x-request-id"]).toMatch(/^r\.[0-9a-f]{12}$/),
			{ requestId: "r" }
		);
	});
});

describe("perCallRequestId", () => {
	it("carries over the headers of a Request-shaped input (not only a real Request)", () => {
		const shaped = { url: "http://x.test/", headers: new Headers({ authorization: "Bearer k" }) };
		const out = withRequestId(undefined, "r", shaped as never);
		const h = new Headers(out.headers as HeadersInit);
		expect(h.get("authorization")).toBe("Bearer k");
		expect(h.get("x-request-id")).toMatch(/^r\.[0-9a-f]{12}$/);
	});

	it("is unique per call, keeps the request id as a prefix and stays within 51 safe characters", () => {
		const base = "0f8fad5b-d9cb-469f-a165-70867728950e";
		const a = perCallRequestId(base);
		expect(a).not.toBe(perCallRequestId(base));
		expect(a.startsWith(`${base}.`)).toBe(true);
		expect(a).toMatch(/^[A-Za-z0-9._:-]{1,51}$/);
	});
	it("cuts a long or odd id to fit and replaces characters the gateway would not take", () => {
		const out = perCallRequestId(`${"x".repeat(80)} é/!`);
		expect(out.length).toBeLessThanOrEqual(51);
		expect(out).toMatch(/^[A-Za-z0-9._:-]+$/);
		expect(perCallRequestId("a b/é")).toMatch(/^a_b__\.[0-9a-f]{12}$/);
		expect(perCallRequestId("")).toMatch(/^req\.[0-9a-f]{12}$/);
	});
	it("gives each gatewayFetch call its own id under one request", async () => {
		const spy = vi.fn(async () => new Response("{}"));
		const ids = await runWithRequestContext(
			async () => {
				await gatewayFetchWith(spy as unknown as typeof fetch, "https://gw.test/a");
				await gatewayFetchWith(spy as unknown as typeof fetch, "https://gw.test/b");
				return spy.mock.calls.map((c) =>
					new Headers((c as unknown as [string, RequestInit])[1].headers).get("x-request-id")
				);
			},
			{ requestId: "req-1" }
		);
		expect(ids[0]).not.toBe(ids[1]);
		expect(ids.every((id) => id?.startsWith("req-1."))).toBe(true);
	});
});

describe("withRequestId with Headers-like input", () => {
	it("keeps Authorization from a Headers instance (the OpenAI SDK path, with withoutContentLength)", () => {
		const init = withoutContentLength({
			method: "POST",
			headers: new Headers({ Authorization: "Bearer t", "content-length": "12" }),
			body: "{}",
		});
		const h = new Headers(withRequestId(init, "r").headers);
		expect(h.get("authorization")).toBe("Bearer t");
		expect(h.get("content-length")).toBeNull();
		expect(h.get("x-request-id")).toMatch(/^r\.[0-9a-f]{12}$/);
	});
	it("keeps the headers of a Headers subclass or an object with its own prototype", () => {
		class MyHeaders extends Headers {}
		const sub = new MyHeaders({ Authorization: "Bearer t" });
		expect(new Headers(withRequestId({ headers: sub }, "r").headers).get("authorization")).toBe(
			"Bearer t"
		);
		const lookalike = {
			forEach(fn: (v: string, k: string) => void) {
				fn("Bearer t", "authorization");
			},
			*[Symbol.iterator]() {
				yield ["authorization", "Bearer t"];
			},
		};
		const out = new Headers(withRequestId({ headers: lookalike as never }, "r").headers);
		expect(out.get("authorization")).toBe("Bearer t");
	});
	it("keeps Authorization through gatewayFetchWith for a pairs array too", async () => {
		const spy = vi.fn(async () => new Response("{}"));
		await gatewayFetchWith(spy as unknown as typeof fetch, "https://gw.test/x", {
			headers: [["Authorization", "Bearer t"]],
		});
		const init = (spy.mock.calls[0] as unknown as [string, RequestInit])[1];
		expect(new Headers(init.headers).get("authorization")).toBe("Bearer t");
	});
});

describe("withRequestId", () => {
	it("adds the header and keeps the caller's others", () => {
		const out = withRequestId({ headers: { Authorization: "Bearer t" }, method: "POST" }, "run-1");
		const h = new Headers(out.headers);
		expect(h.get("x-request-id")).toMatch(/^run-1\.[0-9a-f]{12}$/);
		expect(h.get("authorization")).toBe("Bearer t");
		expect(out.method).toBe("POST");
	});
	it("keeps an id the caller set", () => {
		const h = new Headers(withRequestId({ headers: { "X-Request-Id": "mine" } }, "run-1").headers);
		expect(h.get("x-request-id")).toBe("mine");
	});
	it("keeps a plain-object headers a plain object", () => {
		const out = withRequestId({ headers: { Authorization: "Bearer t" } }, "run-1");
		expect(out.headers).toEqual({
			Authorization: "Bearer t",
			"x-request-id": expect.stringMatching(/^run-1\.[0-9a-f]{12}$/),
		});
		expect(withRequestId(undefined, "run-1").headers).toEqual({
			"x-request-id": expect.stringMatching(/^run-1\.[0-9a-f]{12}$/),
		});
	});
	it("carries a Request input's own headers over", () => {
		const req = new Request("https://gw.test/v1/me", { headers: { authorization: "Bearer t" } });
		const h = new Headers(withRequestId(undefined, "r", req).headers);
		expect(h.get("authorization")).toBe("Bearer t");
		expect(h.get("x-request-id")).toMatch(/^r\.[0-9a-f]{12}$/);
	});
});

describe("gatewayFetch", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("calls the global fetch, looked up at call time, with the request's id", async () => {
		const spy = vi.fn(async () => new Response("{}"));
		vi.stubGlobal("fetch", spy);
		await runWithRequestContext(
			() => gatewayFetch("https://gw.test/v1/models", { method: "GET" }),
			{
				requestId: "req-7",
			}
		);
		const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://gw.test/v1/models");
		expect(new Headers(init.headers).get("x-request-id")).toMatch(/^req-7\.[0-9a-f]{12}$/);
	});

	it("sends a fresh uuid when there is no request context", async () => {
		const spy = vi.fn(async () => new Response("{}"));
		await gatewayFetchWith(spy as unknown as typeof fetch, "https://gw.test/v1/me");
		const init = (spy.mock.calls[0] as unknown as [string, RequestInit])[1];
		expect(new Headers(init.headers).get("x-request-id")).toMatch(
			new RegExp(`^${UUID.source.slice(1, -1)}\\.[0-9a-f]{12}$`)
		);
	});
});

describe("pystinoRequestIdOf", () => {
	it("returns the gateway's id as a log field, or nothing", () => {
		const withId = new Response("", { headers: { "x-pystino-request-id": "pys-1" } });
		expect(pystinoRequestIdOf(withId)).toEqual({ pystinoRequestId: "pys-1" });
		expect(pystinoRequestIdOf(new Response(""))).toEqual({});
		expect(pystinoRequestIdOf(undefined)).toEqual({});
	});
	it("also returns the id that was sent, for a call made through gatewayFetchWith", async () => {
		const response = new Response("", { headers: { "x-pystino-request-id": "pys-2" } });
		const spy = vi.fn(async () => response);
		await runWithRequestContext(
			() => gatewayFetchWith(spy as unknown as typeof fetch, "https://gw.test/x"),
			{ requestId: "req-3" }
		);
		const sent = new Headers(
			(spy.mock.calls[0] as unknown as [string, RequestInit])[1].headers
		).get("x-request-id");
		expect(pystinoRequestIdOf(response)).toEqual({
			requestIdSent: sent,
			pystinoRequestId: "pys-2",
		});
	});
});
