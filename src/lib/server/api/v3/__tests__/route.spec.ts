import { describe, expect, it, vi } from "vitest";
import { error, type RequestEvent, type RequestHandler } from "@sveltejs/kit";
import { z } from "zod";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { defineEndpoint } from "#lib/api/v3/define.ts";
import { STEP_UP_WINDOW_MS } from "#lib/server/code/stepUp.ts";
import { logger } from "#lib/server/logger.ts";
import { runWithRequestContext } from "#lib/server/requestContext.ts";
import { ApiProblem } from "../problem.ts";
import { apiMethodNotAllowed, apiNotFound, apiRoute } from "../route.ts";

const entry = defineEndpoint({
	name: "testThing",
	method: "POST",
	path: "/api/v3/things/{id}",
	area: "account",
	access: "user",
	recentSignIn: false,
	summary: "A test entry.",
	errors: ["conflict"],
	params: z.object({ id: z.string().regex(/^[a-z]+$/) }),
	query: z.object({ limit: z.coerce.number().int().max(10).default(5) }),
	body: z.object({ name: z.string(), tags: z.array(z.string()).optional() }),
	response: z.object({
		id: z.string(),
		at: z.iso.datetime(),
		limit: z.number(),
		items: z.array(z.object({ name: z.string() })),
	}),
});

const AT = new Date("2026-01-02T03:04:05.000Z");

const route = apiRoute(entry, ({ params, query, body }) => ({
	id: params.id,
	at: AT,
	limit: query.limit,
	// Fields the contract does not name must not be sent.
	items: [{ name: body.name, secret: "hidden" }],
	secret: "hidden",
}));

const user = { name: "Test" } as App.Locals["user"];

async function call(
	handler: RequestHandler,
	{
		locals = { sessionId: "s", user, authTime: new Date() } as Partial<App.Locals>,
		method = "POST",
		query = "",
		params = { id: "abc" } as Record<string, string>,
		body = JSON.stringify({ name: "n" }) as string | undefined,
		type = "application/json" as string | null,
		routeId = "/api/v3/things/[id]",
	} = {}
) {
	const url = new URL(`http://localhost/api/v3/things/abc${query}`);
	const request = new Request(url, {
		method,
		headers: type ? { "content-type": type } : {},
		...(body && method !== "GET" ? { body } : {}),
	});
	const event = { request, url, params, locals, route: { id: routeId } } as unknown as RequestEvent;
	const res = await runWithRequestContext(async () => handler(event), { requestId: "req-1" });
	const text = await res.text();
	const json = res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null;
	return { res, text, json };
}

describe("apiRoute", () => {
	it("answers plain JSON with only the contract's fields, dates as ISO 8601, not cached", async () => {
		const { res, json } = await call(route, { query: "?limit=7" });
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/json");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(json).toEqual({
			id: "abc",
			at: "2026-01-02T03:04:05.000Z",
			limit: 7,
			items: [{ name: "n" }],
		});
	});

	it("refuses a caller with no identity, with a problem document", async () => {
		const { res, json } = await call(route, {
			locals: { sessionId: "app:1", appSignIn: { id: "1", appName: "a", deviceName: "d" } },
		});
		expect(res.status).toBe(401);
		expect(res.headers.get("content-type")).toBe("application/problem+json");
		expect(res.headers.get("www-authenticate")).toBe("Bearer");
		expect(json).toEqual({
			type: "urn:cerea:error:unauthenticated",
			title: "Sign-in required",
			status: 401,
			detail: "Sign in to continue.",
			code: "unauthenticated",
			requestId: "req-1",
		});
	});

	it("asks for a recent sign-in with an RFC 9470 challenge", async () => {
		const fresh = apiRoute({ ...entry, recentSignIn: true }, () => ({
			id: "a",
			at: AT,
			limit: 1,
			items: [],
		}));
		for (const authTime of [undefined, new Date(Date.now() - STEP_UP_WINDOW_MS - 1000)]) {
			const { res, json } = await call(fresh, { locals: { sessionId: "s", user, authTime } });
			expect(res.status).toBe(401);
			expect(json.code).toBe("reauth_required");
			const challenge = res.headers.get("www-authenticate");
			expect(challenge).toContain('error="insufficient_user_authentication"');
			expect(challenge).toContain(`max_age="${STEP_UP_WINDOW_MS / 1000}"`);
		}
		expect((await call(fresh)).res.status).toBe(200);
	});

	it.each([
		[{ params: { id: "ABC" } }, ["params.id"]],
		[{ query: "?limit=11" }, ["query.limit"]],
		[{ body: JSON.stringify({ tags: [1] }) }, ["body.name", "body.tags.0"]],
		[{ body: "{" }, ["body"]],
	])("refuses input off the contract, naming the fields: %o", async (input, fields) => {
		const { res, json } = await call(route, input);
		expect(res.status).toBe(400);
		expect(json.code).toBe("invalid_request");
		expect(json.fields).toEqual(fields);
	});

	it("takes a body as application/json only", async () => {
		for (const type of ["text/plain", null]) {
			const { res, json } = await call(route, { type });
			expect(res.status).toBe(415);
			expect(json.code).toBe("unsupported_media_type");
		}
	});

	it("sends nothing unchecked when a response does not match its contract", async () => {
		const log = vi.spyOn(logger, "error");
		const broken = apiRoute(entry, () => ({ id: "content-to-keep-private" }) as never);
		const { res, json } = await call(broken);
		expect(res.status).toBe(500);
		expect(json.code).toBe("internal");
		expect(JSON.stringify(json)).not.toContain("content-to-keep-private");
		expect(JSON.stringify(log.mock.calls)).not.toContain("content-to-keep-private");
		expect(JSON.stringify(log.mock.calls)).toContain("items");
		log.mockRestore();
	});

	it.each([
		[() => error(404, "No such thing."), 404, "not_found", "No such thing."],
		[() => error(429, "Slow down."), 429, "rate_limited", "Slow down."],
		[() => error(502, "Bad answer."), 502, "upstream_error", "Bad answer."],
		[() => error(504, "No answer."), 504, "upstream_timeout", "No answer."],
		[
			() => {
				throw new ApiProblem("conflict", "Already there.");
			},
			409,
			"conflict",
			"Already there.",
		],
		[
			() => {
				throw new Error("a private detail");
			},
			500,
			"internal",
			"Something went wrong.",
		],
	])("turns what a handler throws into a problem", async (thrower, status, code, detail) => {
		// `internal` is every entry's; the rest it has to list.
		const listed = { ...entry, errors: [code as ErrorCode] };
		const { res, json } = await call(apiRoute(listed, thrower as never));
		expect(res.status).toBe(status);
		expect(res.headers.get("content-type")).toBe("application/problem+json");
		expect(json).toMatchObject({ status, code, detail, requestId: "req-1" });
		if (status === 429) expect(res.headers.get("retry-after")).toBe("60");
	});

	it("passes a stream's own Response through", async () => {
		const stream = apiRoute(
			{ ...entry, events: { done: z.object({}) } },
			() => new Response("data: x\n\n", { headers: { "content-type": "text/event-stream" } })
		);
		const { res, text } = await call(stream);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(text).toBe("data: x\n\n");
	});

	it("sends an ownResponse entry's Response as it is", async () => {
		const own = apiRoute(
			{ ...entry, ownResponse: true },
			() => new Response('{"extra":1}', { headers: { "content-type": "application/json" } })
		);
		expect((await call(own)).text).toBe('{"extra":1}');
	});

	it("keeps a header the handler set", async () => {
		const cached = apiRoute(entry, ({ headers }) => {
			headers.set("cache-control", "private, max-age=60");
			return { id: "a", at: AT, limit: 1, items: [] };
		});
		expect((await call(cached)).res.headers.get("cache-control")).toBe("private, max-age=60");
	});

	it("answers 405 with the methods an address takes, and 404 for unknown ones", async () => {
		const notAllowed = await call(apiMethodNotAllowed, {
			method: "DELETE",
			body: undefined,
			routeId: "/api/v3/me",
		});
		expect(notAllowed.res.status).toBe(405);
		expect(notAllowed.res.headers.get("allow")).toBe("GET, HEAD");
		expect(notAllowed.json.code).toBe("method_not_allowed");

		const unknown = await call(apiNotFound, { method: "GET" });
		expect(unknown.res.status).toBe(404);
		expect(unknown.json.code).toBe("not_found");
	});

	it("requires every entry to say whether it needs a recent sign-in", () => {
		// Checked by `npm run check`: the directive fails there if this ever compiles.
		const forgotten = () =>
			// @ts-expect-error recentSignIn is missing
			defineEndpoint({
				name: "x",
				method: "GET",
				path: "/api/v3/x",
				area: "account",
				access: "user",
				summary: "",
				errors: [],
				response: z.object({}),
			});
		expect(forgotten).toBeTypeOf("function");
	});
});

describe("text of an answer", () => {
	it("holds no half of a surrogate pair, which strict readers refuse", async () => {
		const halves = apiRoute(entry, () => ({
			id: "abc",
			at: AT,
			limit: 1,
			items: [{ name: "cut \ud83d" }],
		}));
		const { text, json } = await call(halves);
		expect(text).not.toContain("\\ud");
		expect(json.items[0].name).toBe("cut \uFFFD");
	});
});

describe("apiRoute's body limit", () => {
	const limited = defineEndpoint({ ...entry, name: "limited", maxBodyBytes: 1000 });

	/** A body with no Content-Length, and how much of it was read. */
	function endless() {
		const read = { chunks: 0, cancelled: false };
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					if (read.chunks++ > 100) return controller.close();
					controller.enqueue(new Uint8Array(400).fill(32));
				},
				cancel() {
					read.cancelled = true;
				},
			},
			{ highWaterMark: 0 }
		);
		return { read, stream };
	}

	async function send(handler: RequestHandler, stream: ReadableStream, locals: object) {
		const url = new URL("http://localhost/api/v3/things/abc");
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: stream,
			duplex: "half",
		} as RequestInit);
		const event = { request, url, params: { id: "abc" }, locals } as unknown as RequestEvent;
		return runWithRequestContext(async () => handler(event), { requestId: "req-1" });
	}

	const signedIn = { sessionId: "s", user, authTime: new Date() };

	it("stops reading once a body without Content-Length passes the limit", async () => {
		const { read, stream } = endless();
		const handler = vi.fn();
		const res = await send(apiRoute(limited, handler), stream, signedIn);
		expect(res.status).toBe(413);
		expect(read.cancelled).toBe(true);
		expect(read.chunks).toBeLessThan(5);
		expect(handler).not.toHaveBeenCalled();
	});

	it("reads nothing when the caller or the route's own check refuses", async () => {
		const refusing = apiRoute(limited, vi.fn(), {
			before: () => {
				throw new ApiProblem("forbidden");
			},
		});
		for (const [locals, status] of [
			[{}, 401],
			[signedIn, 403],
		] as const) {
			const { read, stream } = endless();
			expect((await send(refusing, stream, locals)).status).toBe(status);
			expect(read.chunks).toBe(0);
		}
	});
});

describe("a query parameter that is a list", () => {
	const list = defineEndpoint({
		name: "testList",
		method: "GET",
		path: "/api/v3/list",
		area: "account",
		access: "user",
		recentSignIn: false,
		summary: "A test entry.",
		errors: [],
		query: z.object({
			path: z.array(z.string()).max(2).optional(),
			one: z.string().optional(),
		}),
		response: z.object({ path: z.array(z.string()).optional(), one: z.string().optional() }),
	});
	const handler = apiRoute(list, ({ query }) => query);
	const get = async (query: string) =>
		(await call(handler, { method: "GET", query, params: {} })).json;

	it("takes every value, one value as a list of one, and none as absent", async () => {
		expect(await get("?path=a&path=b")).toEqual({ path: ["a", "b"] });
		expect(await get("?path=a")).toEqual({ path: ["a"] });
		expect(await get("")).toEqual({});
		expect((await get("?path=a&path=b&path=c")).code).toBe("invalid_request");
	});

	it("leaves a single parameter to its first value", async () => {
		expect(await get("?one=a&one=b")).toEqual({ one: "a" });
	});
});
