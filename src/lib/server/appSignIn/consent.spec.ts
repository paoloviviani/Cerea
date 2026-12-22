/**
 * The consent page `/app-sign-in` (ADR 0169, sections 5 and 6): what it refuses, that nothing is
 * redirected to before the request is checked, the anti-forgery token, forced re-authentication,
 * renewing a sign-in, and the headers it is served with.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isHttpError, isRedirect, type RequestEvent, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

const settings = vi.hoisted(() => ({
	loginEnabled: true,
	values: {} as Record<string, unknown>,
}));

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) =>
				typeof key === "string" && key in settings.values
					? settings.values[key]
					: Reflect.get(target, key),
		}),
	};
});
vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	get loginEnabled() {
		return settings.loginEnabled;
	},
}));

const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const database = await import("#lib/server/database.ts");
// Read after it is ready: the binding is assigned late, and destructuring copies it.
const { ready } = database;
await ready;
const { collections } = database;
const { createTestUser, cleanupTestData } =
	await import("#lib/server/api/__tests__/testHelpers.ts");
const { saveGrant } = await import("#lib/server/schedules/grants.ts");
const page = await import("../../../routes/app-sign-in/+page.server.ts");
const { logger } = await import("#lib/server/logger.ts");
const { resetAppSignInLimits } = await import("./limits.ts");
const { useAccessToken } = await import("./store.ts");
const { issuerFor } = await import("#lib/server/api/v3/signIn.ts");
const { APP, exchange, pkce, signIn } = await import("./testSignIn.ts");

const ORIGIN = "http://localhost:5173";
const APP_URI = "http://127.0.0.1:53123/callback";

type User = Awaited<ReturnType<typeof createTestUser>>;
let me: User;

beforeAll(async () => {
	await ready;
});
beforeEach(async () => {
	settings.loginEnabled = true;
	settings.values = { USE_USER_TOKEN: false, PUBLIC_ORIGIN: ORIGIN };
	resetAppSignInLimits();
	me = await person();
});
afterEach(async () => {
	await cleanupTestData();
	await collections.scheduleGrants.deleteMany({});
});

async function person(authTime: Date | undefined = new Date()): Promise<User> {
	const test = await createTestUser();
	await collections.sessions.updateOne(
		{ _id: test.session._id },
		{ $set: { ...(authTime ? { authTime } : {}) } }
	);
	await saveGrant(test.user._id, {
		access_token: "gateway-access",
		refresh_token: "idp-refresh",
		expires_at: Math.floor(Date.now() / 1000) + 3600,
		claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
	});
	return test;
}

function query(change: Record<string, string | null> = {}) {
	const q = new URLSearchParams({
		response_type: "code",
		client_id: APP,
		device_name: "Laptop",
		redirect_uri: APP_URI,
		state: "st4te",
		code_challenge: pkce().challenge,
		code_challenge_method: "S256",
	});
	for (const [name, value] of Object.entries(change)) {
		if (value === null) q.delete(name);
		else q.set(name, value);
	}
	return q;
}

interface Outcome {
	data?: Record<string, unknown>;
	status?: number;
	location?: string;
}

async function run(call: () => unknown): Promise<Outcome> {
	try {
		const result = (await call()) as Record<string, unknown>;
		// `fail()` answers an object with a status and data.
		return typeof result?.status === "number"
			? { status: result.status, data: result.data as Record<string, unknown> }
			: { data: result };
	} catch (thrown) {
		if (isRedirect(thrown)) return { status: thrown.status, location: thrown.location };
		if (isHttpError(thrown)) return { status: thrown.status };
		throw thrown;
	}
}

function event(who: User | null, url: URL, init?: RequestInit) {
	return {
		url,
		isDataRequest: false,
		getClientAddress: () => "127.0.0.1",
		locals: who ? { ...who.locals } : { sessionId: "anon", isAdmin: false },
		request: new Request(url, init),
	} as never;
}

const show = (q = query(), who: User | null = me) =>
	run(() => page.load(event(who, new URL(`${ORIGIN}/app-sign-in?${q}`))));

function decide(
	nonce: unknown,
	decision = "allow",
	who: User | null = me,
	headers: Record<string, string> = { origin: ORIGIN }
) {
	const url = new URL(`${ORIGIN}/app-sign-in`);
	const body = new URLSearchParams({ request: String(nonce), decision });
	return run(() =>
		page.actions.default(
			event(who, url, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
				body: body.toString(),
			})
		)
	);
}

const codes = () => collections.appSignInRequests.countDocuments({ kind: "code" });

describe("a grant that cannot be opened", () => {
	it("sends the user through a sign-in, which heals it", async () => {
		settings.values.USE_USER_TOKEN = true;
		await collections.scheduleGrants.updateMany({}, { $set: { refreshSealed: "unreadable" } });
		const { data } = await show();
		expect(data).toMatchObject({ view: "problem", problem: "access" });
		expect(String(data?.signInAgain)).toContain("reauth=1");

		await saveGrant(me.user._id, {
			access_token: "gateway-access",
			refresh_token: "idp-refresh-2",
			expires_at: Math.floor(Date.now() / 1000) + 3600,
			claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
		});
		expect((await show()).data).toMatchObject({ view: "consent" });
	});
});

describe("showing the request", () => {
	it("shows the app, the device, the return address and the account, and grants nothing", async () => {
		const { data, location } = await show();
		expect(location).toBeUndefined();
		expect(data).toMatchObject({
			view: "consent",
			appName: APP,
			deviceName: "Laptop",
			redirectUri: APP_URI,
			renew: false,
		});
		expect(await codes()).toBe(0);
		expect(await collections.appSignIns.countDocuments()).toBe(0);
	});

	it("is asked every time, also for an app already signed in", async () => {
		await signIn(me.user._id);
		expect((await show()).data).toMatchObject({ view: "consent" });
	});

	it.each([
		["redirect_uri", { redirect_uri: "https://evil.example/" }],
		["redirect_uri", { redirect_uri: "http://localhost:80/" }],
		["pkce", { code_challenge: null }],
		["pkce", { code_challenge_method: "plain" }],
		["name", { client_id: "a\u202Eb" }],
		["parameters", { response_type: "token" }],
	])("shows an error (%s) and never redirects", async (problem, change) => {
		const outcome = await show(query(change));
		expect(outcome.location).toBeUndefined();
		expect(outcome.data).toEqual({ view: "problem", problem });
		expect(await collections.appSignInRequests.countDocuments()).toBe(0);
	});

	it("is not available where there is no sign-in", async () => {
		settings.loginEnabled = false;
		expect((await show(query(), null)).data).toEqual({ view: "problem", problem: "unavailable" });
	});

	it("refuses a signed-out request and one made with an app token", async () => {
		expect((await show(query(), null)).status).toBe(401);
		const withApp = { ...me, locals: { ...me.locals, appSignIn: { id: "x" } } } as never;
		expect((await show(query(), withApp)).status).toBe(401);
	});

	it("never draws from a client-side navigation", async () => {
		const outcome = await run(() =>
			page.load({
				...(event(me, new URL(`${ORIGIN}/app-sign-in?${query()}`)) as object),
				isDataRequest: true,
			} as never)
		);
		expect(outcome.data).toEqual({ view: "reload" });
		expect(await collections.appSignInRequests.countDocuments()).toBe(0);
	});

	it("limits how often one user can ask", async () => {
		for (let i = 0; i < 20; i++) await show();
		expect((await show()).data).toEqual({ view: "problem", problem: "limited" });
	});

	it("works for an administrator like for anyone", async () => {
		const admin = { ...me, locals: { ...me.locals, isAdmin: true } };
		const { data } = await show(query(), admin);
		expect(data?.view).toBe("consent");
		expect((await decide(data?.nonce, "allow", admin)).status).toBe(303);
	});
});

describe("deciding", () => {
	const nonceFor = async (q = query()) => (await show(q)).data?.nonce;

	it("sends the app a code and its state", async () => {
		const { verifier, challenge } = pkce();
		const outcome = await decide(await nonceFor(query({ code_challenge: challenge })));
		expect(outcome.status).toBe(303);
		const target = new URL(String(outcome.location));
		expect(`${target.origin}${target.pathname}`).toBe(APP_URI);
		expect(target.searchParams.get("state")).toBe("st4te");
		const code = String(target.searchParams.get("code"));
		const grant = await exchange({ code, verifier });
		expect(grant.ok).toBe(true);
		if (grant.ok) expect(await useAccessToken(grant.tokens.accessToken)).not.toBeNull();
	});

	it.each(["allow", "cancel"])("says who answers on %s (RFC 9207)", async (decision) => {
		const outcome = await decide(await nonceFor(), decision);
		expect(new URL(String(outcome.location)).searchParams.get("iss")).toBe(ORIGIN);
	});

	it("names the public origin as issuer, else the request's, with no trailing slash", () => {
		const url = new URL("http://internal:3000/app-sign-in?x=1");
		settings.values.PUBLIC_ORIGIN = "https://chat.example.org/";
		expect(issuerFor(url.origin)).toBe("https://chat.example.org");
		settings.values.PUBLIC_ORIGIN = "";
		expect(issuerFor(url.origin)).toBe("http://internal:3000");
	});

	it("sends access_denied on cancel, and no code", async () => {
		const outcome = await decide(await nonceFor(), "cancel");
		const target = new URL(String(outcome.location));
		expect(target.searchParams.get("error")).toBe("access_denied");
		expect(target.searchParams.get("code")).toBeNull();
		expect(await codes()).toBe(0);
	});

	it("allows nothing without the word allow", async () => {
		const outcome = await decide(await nonceFor(), "");
		expect(outcome).toMatchObject({ status: 400 });
		expect(await codes()).toBe(0);
	});

	it("takes each form once", async () => {
		const nonce = await nonceFor();
		expect((await decide(nonce)).status).toBe(303);
		expect((await decide(nonce)).data).toEqual({ problem: "expired" });
		expect(await codes()).toBe(1);
	});

	it("takes a form only from the session it was made for", async () => {
		const nonce = await nonceFor();
		const other = await person();
		expect((await decide(nonce, "allow", other)).data).toEqual({ problem: "expired" });
		const sameUserNewSession = { ...me, locals: { ...me.locals, sessionId: "another" } };
		expect((await decide(nonce, "allow", sameUserNewSession)).data).toEqual({
			problem: "expired",
		});
		expect((await decide("made-up")).data).toEqual({ problem: "expired" });
		expect(await codes()).toBe(0);
	});

	it.each([
		["no Origin", {}],
		["another Origin", { origin: "https://evil.example" }],
		["a null Origin", { origin: "null" }],
	])("refuses %s", async (_, headers) => {
		const nonce = await nonceFor();
		expect((await decide(nonce, "allow", me, headers as Record<string, string>)).status).toBe(403);
		expect(await codes()).toBe(0);
	});

	it("refuses signed out, with an app token, and with sign-in off", async () => {
		const nonce = await nonceFor();
		expect((await decide(nonce, "allow", null)).status).toBe(403);
		const withApp = { ...me, locals: { ...me.locals, appSignIn: { id: "x" } } } as never;
		expect((await decide(nonce, "allow", withApp)).status).toBe(403);
		settings.loginEnabled = false;
		expect((await decide(nonce)).status).toBe(403);
		expect(await codes()).toBe(0);
	});
});

describe("max_age", () => {
	const hourAgo = () => new Date(Date.now() - 3600_000);

	it("sends an old sign-in to the identity provider and back, once", async () => {
		const stale = await person(hourAgo());
		const outcome = await show(query({ max_age: "600" }), stale);
		expect(outcome.status).toBe(302);
		const login = new URL(String(outcome.location), ORIGIN);
		expect(login.pathname).toBe("/login");
		expect(login.searchParams.get("reauth")).toBe("1");
		const back = new URL(String(login.searchParams.get("next")), ORIGIN);
		expect(back.pathname).toBe("/app-sign-in");
		expect(back.searchParams.get("max_age")).toBe("600");
		// Back without a fresher auth_time: the redirect proves nothing, and there is no loop.
		const second = await show(back.searchParams, stale);
		expect(second.location).toBeUndefined();
		expect(second.data).toMatchObject({ view: "problem", problem: "reauth" });
	});

	it("goes on when auth_time is recent enough, and checks it again on the click", async () => {
		const { data } = await show(query({ max_age: "600" }));
		expect(data?.view).toBe("consent");
		await collections.sessions.updateOne(
			{ _id: me.session._id },
			{ $set: { authTime: hourAgo() } }
		);
		expect((await decide(data?.nonce)).data).toMatchObject({ problem: "reauth" });
		expect(await codes()).toBe(0);
	});

	it("treats a sign-in with no auth_time as old", async () => {
		const unknown = await person(undefined);
		await collections.sessions.updateOne(
			{ _id: unknown.session._id },
			{ $unset: { authTime: "" } }
		);
		expect((await show(query({ max_age: "600" }), unknown)).status).toBe(302);
	});
});

describe("renewing a sign-in", () => {
	it("says so on the page and replaces that row's tokens", async () => {
		const old = await signIn(me.user._id, { authTime: new Date(Date.now() - 9 * 86_400_000) });
		const { verifier, challenge } = pkce();
		const { data } = await show(query({ sign_in_id: old.signInId, code_challenge: challenge }));
		expect(data).toMatchObject({ view: "consent", renew: true });
		const outcome = await decide(data?.nonce);
		const code = String(new URL(String(outcome.location)).searchParams.get("code"));
		const grant = await exchange({ code, verifier });
		expect(grant.ok && grant.tokens.signInId).toBe(old.signInId);
		expect(await useAccessToken(old.accessToken)).toBeNull();
		expect(await collections.appSignIns.countDocuments()).toBe(1);
	});

	it("answers the same for another user's id, an unknown one and another app's", async () => {
		const theirs = await signIn((await person()).user._id);
		const mine = await signIn(me.user._id);
		const changes: Record<string, string>[] = [
			{ sign_in_id: theirs.signInId },
			{ sign_in_id: new ObjectId().toString() },
			{ sign_in_id: mine.signInId, client_id: "Another app" },
		];
		for (const change of changes) {
			const outcome = await show(query(change));
			expect(outcome.location).toBeUndefined();
			expect(outcome.data).toMatchObject({ view: "problem", problem: "renew" });
		}
		expect(await collections.appSignInRequests.countDocuments({ kind: "consent" })).toBe(0);
	});
});

describe("the way back to the app", () => {
	/** The parameters of the button's link, which must lead to the app's own address. */
	function sent(back: unknown) {
		const target = new URL(String(back));
		expect(`${target.origin}${target.pathname}`).toBe(APP_URI);
		return Object.fromEntries(target.searchParams);
	}
	const unknown = {
		error: "invalid_request",
		error_description: "unknown_sign_in_id",
		state: "st4te",
		iss: ORIGIN,
	};
	const denied = { error: "access_denied", state: "st4te", iss: ORIGIN };

	it("says the sign-in id is unknown, the same for another user's", async () => {
		const theirs = await signIn((await person()).user._id);
		for (const id of [theirs.signInId, new ObjectId().toString()]) {
			const { data } = await show(query({ sign_in_id: id }));
			expect(sent(data?.back)).toEqual(unknown);
		}
	});

	it("says so too when the sign-in ended while the page was open", async () => {
		const old = await signIn(me.user._id);
		const { data } = await show(query({ sign_in_id: old.signInId }));
		await collections.appSignIns.deleteMany({});
		const outcome = await decide(data?.nonce);
		expect(outcome.data).toMatchObject({ problem: "renew" });
		expect(sent(outcome.data?.back)).toEqual(unknown);
	});

	it("answers access_denied when the sign-in cannot be made recent", async () => {
		const stale = await person(new Date(Date.now() - 3600_000));
		const { data } = await show(query({ max_age: "600", _asked: "1" }), stale);
		expect(sent(data?.back)).toEqual(denied);

		const shown = await show(query({ max_age: "600" }));
		await collections.sessions.updateOne(
			{ _id: me.session._id },
			{ $set: { authTime: new Date(Date.now() - 3600_000) } }
		);
		expect(sent((await decide(shown.data?.nonce)).data?.back)).toEqual(denied);
	});

	it("answers access_denied when there is no access to give", async () => {
		const shown = await show();
		await collections.scheduleGrants.deleteMany({});
		expect(sent((await decide(shown.data?.nonce)).data?.back)).toEqual(denied);
		expect(sent((await show()).data?.back)).toEqual(denied);
	});

	it("offers none for a bad return address, a stale form or too many tries", async () => {
		const bad = await show(
			query({ redirect_uri: "https://example.org/", sign_in_id: "0".repeat(24) })
		);
		expect(bad.data).toEqual({ view: "problem", problem: "redirect_uri" });
		expect((await decide("made-up")).data).toEqual({ problem: "expired" });
		let last = await show();
		for (let i = 0; i < 40; i++) last = await show();
		expect(last.data).toEqual({ view: "problem", problem: "limited" });
	});
});

describe("without a background grant", () => {
	const expiresAt = new Date(Date.now() + 1800_000);
	const withToken = () =>
		collections.sessions.updateOne(
			{ _id: me.session._id },
			{ $set: { oauth: { token: { value: "provider-token", expiresAt } } } }
		);

	beforeEach(async () => {
		await collections.scheduleGrants.deleteMany({});
	});

	it("lasts only as long as the provider's token", async () => {
		await withToken();
		const { verifier, challenge } = pkce();
		const { data } = await show(query({ code_challenge: challenge }));
		const outcome = await decide(data?.nonce);
		const code = String(new URL(String(outcome.location)).searchParams.get("code"));
		const grant = await exchange({ code, verifier });
		expect(grant.ok).toBe(true);
		const row = await collections.appSignIns.findOne({});
		expect(row?.boundUntil).toEqual(expiresAt);
		expect(JSON.stringify(row)).not.toContain("provider-token");
	});

	it("is refused when there is no token to bound it by", async () => {
		const { data, location } = await show();
		expect(location).toBeUndefined();
		expect(data).toMatchObject({ view: "problem", problem: "access" });
		expect(String(data?.signInAgain)).toContain("offline=1");
	});

	it("is refused where each user's own token is needed", async () => {
		await withToken();
		settings.values.USE_USER_TOKEN = true;
		expect((await show()).data).toMatchObject({ view: "problem", problem: "access" });
	});
});

describe("headers", () => {
	const serve = (response: () => Response, method = "GET") =>
		testRequest((async () => response()) as RequestHandler, {
			path: "/app-sign-in",
			routeId: "/app-sign-in",
			method,
			headers: { cookie: me.cookie, ...(method === "POST" ? { origin: ORIGIN } : {}) },
		});

	it("is never framed or stored, whatever framing the instance allows", async () => {
		settings.values.ALLOW_IFRAME = "true";
		const res = await serve(() => new Response("page"));
		expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(res.headers.get("x-frame-options")).toBe("DENY");
		expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
		expect(res.headers.get("cache-control")).toBe("no-store");
		// Not no-referrer on the document: the browser would send `Origin: null` with the form.
		expect(res.headers.get("referrer-policy")).toBe("same-origin");
	});

	it("sends no referrer to the app", async () => {
		const res = await serve(
			() => new Response(null, { status: 303, headers: { location: APP_URI } }),
			"POST"
		);
		expect(res.headers.get("referrer-policy")).toBe("no-referrer");
	});
});

describe("signing in first, and logs", () => {
	it("returns here from the sign-in with the query intact", async () => {
		const { sanitizeReturnPath } = await import("#lib/server/auth.ts");
		const path = `/app-sign-in?${query({ max_age: "600", state: "a b&c=d" })}`;
		expect(sanitizeReturnPath(path)).toBe(path);
	});

	it("writes no query and no token into the request log", async () => {
		const lines: unknown[] = [];
		const spies = (["trace", "debug", "info", "warn", "error"] as const).map((level) =>
			vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
				lines.push(args);
			}) as never)
		);
		const q = query();
		for (const [path, routeId] of [
			[`/app-sign-in?${q}`, "/app-sign-in"],
			["/api/v3/me", "/api/v3/me"],
		] as const) {
			await testRequest((async () => new Response("ok")) as RequestHandler, {
				path,
				// `/api/v3/me` is not a route of this build.
				routeId: routeId as RequestEvent["route"]["id"],
				headers: { authorization: "Bearer cerea_at_secretsecret", cookie: me.cookie },
			});
		}
		const logged = JSON.stringify(lines);
		expect(logged).toContain("/app-sign-in");
		expect(logged).not.toContain(String(q.get("code_challenge")));
		expect(logged).not.toContain("st4te");
		expect(logged).not.toContain("secretsecret");
		for (const spy of spies) spy.mockRestore();
	});
});
