/**
 * The token and revocation endpoints and a bearer request, through the real `handle` hook
 * (ADR 0169, sections 5 and 6): no cookie, never an administrator, never a fallback to the session,
 * and the account checks a web session gets.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

const gatewayAnswer = vi.hoisted(() => ({
	on: false,
	value: undefined as unknown,
}));

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) => {
				if (gatewayAnswer.on && key === "OPENAI_BASE_URL") return "http://gateway.invalid/v1";
				if (gatewayAnswer.on && key === "USE_USER_TOKEN") return true;
				return Reflect.get(target, key);
			},
		}),
	};
});
vi.mock("#lib/server/identity/gatewayIdentity.ts", async (original) => ({
	...(await original<typeof import("#lib/server/identity/gatewayIdentity.ts")>()),
	me: async (token: string) =>
		typeof gatewayAnswer.value === "function"
			? gatewayAnswer.value(token)
			: gatewayAnswer.value,
}));
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
	triggerOauthFlow: async () =>
		new Response(null, { status: 302, headers: { location: "https://idp.invalid/authorize" } }),
}));

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const database = await import("#lib/server/database.ts");
// Read after it is ready: the binding is assigned late, and destructuring copies it.
const { ready } = database;
await ready;
const { collections } = database;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const grants = await import("#lib/server/schedules/grants.ts");
const { saveGrant } = grants;
const { acquireLock, releaseLock } = await import("#lib/migrations/lock.ts");
const { forgetGatewaySession, gatewaySessionCheck } = await import("#lib/server/gatewaySession.ts");
const { callerIdentity } = await import("#lib/server/admin.ts");
const tokenRoute = await import("../../../routes/api/v3/auth/token/+server.ts");
const revokeRoute = await import("../../../routes/api/v3/auth/revoke/+server.ts");
const { resetAppSignInLimits } = await import("./limits.ts");
const { APP, makeCode, REDIRECT, signIn } = await import("./testSignIn.ts");

let seen: App.Locals | undefined;
const stub = (async ({ locals }) => {
	seen = { ...locals };
	return new Response("ok");
}) as RequestHandler;

let userId: ObjectId;
let cookie: string;

beforeAll(async () => {
	await ready;
});
beforeEach(async () => {
	seen = undefined;
	resetAppSignInLimits();
	gatewayAnswer.on = false;
	const test = await createTestUser();
	userId = test.user._id;
	cookie = test.cookie;
	await grant(userId);
});
afterEach(async () => {
	await cleanupTestData();
	await collections.scheduleGrants.deleteMany({});
});

const grant = (id: ObjectId) =>
	saveGrant(id, {
		access_token: `gateway-${id}`,
		refresh_token: "idp-refresh",
		expires_at: Math.floor(Date.now() / 1000) + 3600,
		claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
	});

const call = (
	headers: Record<string, string>,
	{ path = "/api/v3/me", routeId = path as string, method = "GET" } = {}
) =>
	testRequest(stub, {
		path,
		method,
		headers,
		routeId: routeId as RequestEvent["route"]["id"],
	});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("a bearer request under /api/v3", () => {
	it("is the sign-in's user, with its own authTime, and sets no cookie", async () => {
		const authTime = new Date(Date.now() - 3600_000);
		const tokens = await signIn(userId, { authTime });
		const res = await call(bearer(tokens.accessToken));
		expect(res.status).toBe(200);
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
		expect(seen?.sessionId).toBe(`app:${tokens.signInId}`);
		expect(seen?.user?._id).toEqual(userId);
		expect(seen?.authTime).toEqual(authTime);
		expect(seen?.token).toBe(`gateway-${userId}`);
		expect(seen?.appSignIn).toEqual({
			id: tokens.signInId,
			appName: APP,
			deviceName: "Laptop",
		});
	});

	it("is never an administrator", async () => {
		await collections.users.updateOne({ _id: userId }, { $set: { isAdmin: true } });
		const tokens = await signIn(userId);
		await call(bearer(tokens.accessToken));
		expect(seen?.isAdmin).toBe(false);
		expect(seen?.user?.isAdmin).toBe(false);
		const locals = seen as App.Locals;
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ is_admin: true, groups: [] }))
		);
		expect((await callerIdentity({ ...locals, token: "t" }))?.isAdmin).toBe(false);
		vi.unstubAllGlobals();
	});

	it("ignores the cookie entirely", async () => {
		const other = await createTestUser();
		await grant(other.user._id);
		const tokens = await signIn(other.user._id);
		const res = await call({ ...bearer(tokens.accessToken), cookie });
		expect(seen?.user?._id).toEqual(other.user._id);
		expect(res.headers.get("set-cookie")).toBeNull();
	});

	it.each([
		["unknown", () => "cerea_at_" + "A".repeat(43)],
		["a refresh token", (t: { refreshToken: string }) => t.refreshToken],
		["someone's other kind of token", () => "ghp_something"],
		["empty", () => ""],
		["two words", () => "a b"],
	])("refuses a token that is %s, never falling back to the cookie", async (_, make) => {
		const tokens = await signIn(userId);
		const res = await call({ ...bearer(make(tokens)), cookie });
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
		expect(res.headers.get("content-type")).toBe("application/problem+json");
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(await res.json()).toMatchObject({ status: 401, code: "invalid_token" });
		expect(seen).toBeUndefined();
	});

	it("refuses a revoked and an expired token", async () => {
		const tokens = await signIn(userId);
		await collections.appSignIns.updateOne(
			{ _id: new ObjectId(tokens.signInId) },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		expect((await call(bearer(tokens.accessToken))).status).toBe(401);
		const next = await signIn(userId);
		await collections.appSignIns.updateOne(
			{ _id: new ObjectId(next.signInId) },
			{ $set: { revokedAt: new Date() } }
		);
		expect((await call(bearer(next.accessToken))).status).toBe(401);
	});

	it.each([
		["another scheme", (t: string) => `Token ${t}`],
		["no scheme", (t: string) => t],
		["no space", (t: string) => `Bearer${t}`],
		["basic auth", (t: string) => `Basic ${t}`],
	])("refuses an app token sent with %s, never the cookie in its place", async (_, make) => {
		const tokens = await signIn(userId);
		for (const token of [tokens.accessToken, tokens.refreshToken]) {
			const res = await call({ authorization: make(token), cookie });
			expect(res.status).toBe(401);
			expect(res.headers.get("set-cookie")).toBeNull();
			expect(await res.json()).toMatchObject({ code: "invalid_token" });
			expect(seen).toBeUndefined();
		}
	});

	it("leaves a request with no bearer token to the web session", async () => {
		await call({ cookie });
		expect(seen?.user?._id).toEqual(userId);
		expect(seen?.appSignIn).toBeUndefined();
	});

	it("answers reauth_required when there is no grant to call the gateway with", async () => {
		const tokens = await signIn(userId);
		await collections.scheduleGrants.deleteMany({});
		const res = await call(bearer(tokens.accessToken));
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toContain("insufficient_user_authentication");
		expect(await res.json()).toMatchObject({ code: "reauth_required" });
		expect(seen).toBeUndefined();
	});

	it("lets a bounded sign-in through without a grant, with no gateway token", async () => {
		await collections.scheduleGrants.deleteMany({});
		const tokens = await signIn(userId, { boundUntil: new Date(Date.now() + 600_000) });
		expect((await call(bearer(tokens.accessToken))).status).toBe(200);
		expect(seen?.token).toBeUndefined();
	});

	it("ends the sign-in of an account that is gone or merged away", async () => {
		const tokens = await signIn(userId);
		await collections.users.updateOne({ _id: userId }, { $set: { mergedInto: new ObjectId() } });
		expect((await call(bearer(tokens.accessToken))).status).toBe(401);
		const row = await collections.appSignIns.findOne({ _id: new ObjectId(tokens.signInId) });
		expect(row?.revokedAt).toBeDefined();
	});
});

describe("the gateway's account checks", () => {
	const valid = (extra: Record<string, unknown> = {}) => ({
		ok: true,
		value: { id: "gw", is_admin: false, groups: [], ...extra },
	});
	const ended = async (signInId: string) =>
		Boolean((await collections.appSignIns.findOne({ _id: new ObjectId(signInId) }))?.revokedAt);

	beforeEach(() => {
		gatewayAnswer.on = true;
		gatewayAnswer.value = valid({ is_admin: true });
	});

	it("lets a good account through, still not as an administrator", async () => {
		const tokens = await signIn(userId);
		expect((await call(bearer(tokens.accessToken))).status).toBe(200);
		expect(seen?.isAdmin).toBe(false);
	});

	it("ends the sign-in of a disabled account", async () => {
		const tokens = await signIn(userId);
		gatewayAnswer.value = { ok: false, refused: true };
		const res = await call(bearer(tokens.accessToken));
		expect(res.status).toBe(401);
		expect(await ended(tokens.signInId)).toBe(true);
	});

	it("ends a sign-in made before sessions_valid_after, and keeps a later one", async () => {
		const old = await signIn(userId, { signedInAt: new Date(Date.now() - 3600_000) });
		const fresh = await signIn(userId);
		gatewayAnswer.value = valid({
			sessions_valid_after: new Date(Date.now() - 60_000).toISOString(),
		});
		expect((await call(bearer(old.accessToken))).status).toBe(401);
		expect((await call(bearer(fresh.accessToken))).status).toBe(200);
		expect(await ended(old.signInId)).toBe(true);
		expect(await ended(fresh.signInId)).toBe(false);
	});

	it("asks at most once a minute", async () => {
		const tokens = await signIn(userId);
		await call(bearer(tokens.accessToken));
		gatewayAnswer.value = { ok: false, refused: true };
		expect((await call(bearer(tokens.accessToken))).status).toBe(200);
		forgetGatewaySession(`app:${tokens.signInId}`);
		expect((await call(bearer(tokens.accessToken))).status).toBe(401);
	});

	const refused = { ok: false, refused: true };
	/** What a web login does while the app's request is in flight: a new token, the old one revoked. */
	const replaceToken = (value: string) =>
		grants.saveGrant(userId, {
			access_token: value,
			refresh_token: `refresh-of-${value}`,
			expires_at: Math.floor(Date.now() / 1000) + 3600,
			claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
		});

	it("keeps the sign-in when a web login revoked the token just sent", async () => {
		const tokens = await signIn(userId);
		const asked: string[] = [];
		gatewayAnswer.value = async (token: string) => {
			asked.push(token);
			if (token !== `gateway-${userId}`) return valid();
			await replaceToken("gateway-after-login");
			return refused;
		};
		expect((await call(bearer(tokens.accessToken))).status).toBe(200);
		expect(seen?.token).toBe("gateway-after-login");
		expect(asked).toEqual([`gateway-${userId}`, "gateway-after-login"]);
		expect(await ended(tokens.signInId)).toBe(false);
	});

	it("is not ended by a refusal remembered for an earlier token", async () => {
		const tokens = await signIn(userId);
		gatewayAnswer.value = refused;
		await gatewaySessionCheck(`app:${tokens.signInId}`, "an-earlier-token");
		gatewayAnswer.value = valid();
		expect((await call(bearer(tokens.accessToken))).status).toBe(200);
		expect(await ended(tokens.signInId)).toBe(false);
	});

	it("answers 503 when the token is replaced under the retry too", async () => {
		const tokens = await signIn(userId);
		let logins = 0;
		gatewayAnswer.value = async () => {
			await replaceToken(`gateway-${++logins}`);
			return refused;
		};
		expect((await call(bearer(tokens.accessToken))).status).toBe(503);
		expect(await ended(tokens.signInId)).toBe(false);
		gatewayAnswer.value = valid();
		expect((await call(bearer(tokens.accessToken))).status).toBe(200);
	});

	it("answers 503 when the grant cannot be read again, and keeps the sign-in", async () => {
		const tokens = await signIn(userId);
		const key = `schedule.grant.refresh:${userId.toString()}`;
		let lock: Awaited<ReturnType<typeof acquireLock>> | undefined;
		gatewayAnswer.value = async () => {
			lock = await acquireLock(key);
			return refused;
		};
		try {
			expect((await call(bearer(tokens.accessToken))).status).toBe(503);
		} finally {
			if (lock) await releaseLock(key, lock);
		}
		expect(await ended(tokens.signInId)).toBe(false);
	}, 20_000);

	it("answers 503 when the gateway cannot be reached, and keeps the sign-in", async () => {
		const tokens = await signIn(userId);
		gatewayAnswer.value = { ok: false, refused: false };
		const res = await call(bearer(tokens.accessToken));
		expect(res.status).toBe(503);
		expect(seen).toBeUndefined();
		expect(await ended(tokens.signInId)).toBe(false);
	});
});

describe("an app token outside /api/v3", () => {
	it.each([
		["/api/v2/user", "/api/v2/user"],
		["/api/v2/code/agents", "/api/v2/code/agents"],
		["/conversation", "/conversation"],
		["/", "/"],
		["/admin/stats/compute", "/admin/stats/compute"],
		["/api/v3/me", "/api/v2/user"],
	])("is refused at %s (route %s), cookie or not", async (path, routeId) => {
		const tokens = await signIn(userId);
		for (const token of [tokens.accessToken, tokens.refreshToken]) {
			const res = await call({ ...bearer(token), cookie }, { path, routeId });
			expect(res.status).toBe(401);
			expect(res.headers.get("set-cookie")).toBeNull();
			expect(seen).toBeUndefined();
		}
	});
});

describe("the token and revocation endpoints", () => {
	const post = (
		route: { POST: unknown },
		path: string,
		fields: Record<string, string> | string,
		headers: Record<string, string> = {}
	) =>
		testRequest(route.POST as RequestHandler, {
			path,
			method: "POST",
			routeId: path as RequestEvent["route"]["id"],
			headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
			body: typeof fields === "string" ? fields : new URLSearchParams(fields).toString(),
		});
	const token = (fields: Record<string, string> | string, headers?: Record<string, string>) =>
		post(tokenRoute, "/api/v3/auth/token", fields, headers);
	const revoke = (fields: Record<string, string>) =>
		post(revokeRoute, "/api/v3/auth/revoke", fields);
	const codeFields = (made: { code: string; verifier: string }) => ({
		grant_type: "authorization_code",
		code: made.code,
		code_verifier: made.verifier,
		client_id: APP,
		redirect_uri: REDIRECT,
	});

	it("exchanges a code and refreshes, signed out, with no cookie either way", async () => {
		const res = await token(codeFields(await makeCode(userId)), {
			cookie,
			origin: "https://elsewhere.invalid",
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("set-cookie")).toBeNull();
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
		const body = await res.json();
		expect(body).toMatchObject({ token_type: "Bearer" });
		expect(body.sign_in_id).toMatch(/^[0-9a-f]{24}$/);
		const next = await token({
			grant_type: "refresh_token",
			refresh_token: body.refresh_token,
			client_id: APP,
		});
		expect(next.status).toBe(200);
		expect((await next.json()).refresh_token).not.toBe(body.refresh_token);
	});

	it.each([
		["another grant type", { grant_type: "password" }, "unsupported_grant_type"],
		["no grant type", {}, "invalid_request"],
		["a missing verifier", { grant_type: "authorization_code", code: "x" }, "invalid_request"],
		[
			"a bad code",
			{
				grant_type: "authorization_code",
				code: "x",
				code_verifier: "v".repeat(43),
				client_id: APP,
				redirect_uri: REDIRECT,
			},
			"invalid_grant",
		],
		[
			"a bad refresh token",
			{ grant_type: "refresh_token", refresh_token: "cerea_rt_x", client_id: APP },
			"invalid_grant",
		],
	])("answers %s with an RFC 6749 error", async (_, fields, error) => {
		const res = await token(fields as Record<string, string>);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error });
	});

	it("takes a form and nothing else, with no parameter twice", async () => {
		const json = await token("{}", { "content-type": "application/json" });
		expect(json.status).toBe(400);
		const twice = await token("grant_type=refresh_token&grant_type=refresh_token");
		expect(await twice.json()).toMatchObject({ error: "invalid_request" });
		const huge = await token(`grant_type=x&pad=${"a".repeat(20_000)}`);
		expect(huge.status).toBe(400);
	});

	it("limits tries from one address", async () => {
		let last: Response | undefined;
		for (let i = 0; i < 121; i++) last = await token({ grant_type: "password" });
		expect(last?.status).toBe(429);
		expect(last?.headers.get("retry-after")).toBe("60");
		let revoked: Response | undefined;
		for (let i = 0; i < 61; i++) revoked = await revoke({ token: "x" });
		expect(revoked?.status).toBe(429);
	});

	it("revokes, and answers 200 to anything", async () => {
		const tokens = await signIn(userId);
		for (const value of ["junk", "cerea_at_unknown", tokens.refreshToken, tokens.refreshToken]) {
			const res = await revoke({ token: value });
			expect(res.status).toBe(200);
			expect(res.headers.get("set-cookie")).toBeNull();
		}
		expect((await call(bearer(tokens.accessToken))).status).toBe(401);
		expect((await revoke({})).status).toBe(400);
	});

	it("does not widen the login wall", async () => {
		const res = await call({}, { path: "/api/v3/me", routeId: "/api/v3/me" });
		expect(res.status).toBe(401);
		expect(seen).toBeUndefined();
	});
});
