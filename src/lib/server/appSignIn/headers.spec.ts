/**
 * A bearer request leaves the hook before the normal path: it gets the same body refusals and the
 * same response headers as a signed-in web request (ADR 0169, section 6).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
}));

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const database = await import("#lib/server/database.ts");
const { ready } = database;
await ready;
const { collections } = database;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { getRequestContext } = await import("#lib/server/requestContext.ts");
const { signIn } = await import("./testSignIn.ts");

let cookie: string;
let token: string;
let context: { user?: string; statusCode?: number } | undefined;
let reached = 0;

beforeAll(async () => {
	await ready;
});
beforeEach(async () => {
	const test = await createTestUser();
	cookie = test.cookie;
	await collections.users.updateOne({ _id: test.user._id }, { $set: { username: "ada" } });
	token = (await signIn(test.user._id, { boundUntil: new Date(Date.now() + 600_000) })).accessToken;
	reached = 0;
});
afterEach(async () => {
	await cleanupTestData();
});

const stub = (async () => {
	reached++;
	context = getRequestContext();
	return Response.json({ ok: true });
}) as RequestHandler;

const send = (
	who: "web" | "app",
	{ method = "GET", type, body }: { method?: string; type?: string; body?: string } = {}
) =>
	testRequest(stub, {
		path: "/api/v3/me",
		routeId: "/api/v3/me" as RequestEvent["route"]["id"],
		method,
		body,
		headers: {
			...(who === "web"
				? { cookie, origin: "http://localhost:5173" }
				: { authorization: `Bearer ${token}` }),
			...(type ? { "content-type": type } : {}),
			...(body ? { "content-length": String(body.length) } : {}),
		},
	});

const headersOf = (res: Response) =>
	Object.fromEntries([...res.headers].filter(([name]) => name !== "set-cookie"));

describe("a bearer request beside a web one", () => {
	it.each([
		["a read", {}],
		["a write", { method: "POST", type: "application/json", body: "{}" }],
	])("gets the same response headers for %s", async (_, request) => {
		const web = await send("web", request);
		const app = await send("app", request);
		expect(web.status).toBe(200);
		expect(app.status).toBe(200);
		expect(headersOf(app)).toEqual(headersOf(web));
		expect(app.headers.get("content-security-policy")).toContain("frame-ancestors");
		expect(context).toMatchObject({ user: "ada" });
	});

	it.each(["text/plain", "application/x-www-form-urlencoded", "application/octet-stream"])(
		"refuses a %s body as for a web request",
		async (type) => {
			const app = await send("app", { method: "POST", type, body: "a=1" });
			expect(app.status).toBe(415);
			expect(await app.json()).toMatchObject({ code: "unsupported_media_type" });
			expect(reached).toBe(0);
		}
	);

	it("refuses a body over the limit", async () => {
		const res = await testRequest(stub, {
			path: "/api/v3/me",
			routeId: "/api/v3/me" as RequestEvent["route"]["id"],
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				"content-length": String(16 * 1024 * 1024),
			},
		});
		expect(res.status).toBe(413);
		expect(reached).toBe(0);
	});
});
