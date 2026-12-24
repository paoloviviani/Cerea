/**
 * What each answer of the identity provider does to a sign-in and to a background grant. The real
 * openid-client reads the answers; only `fetch` is faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addMinutes, subMinutes } from "date-fns";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/appConfig.ts", async (original) => {
	const real = await original<typeof import("#lib/server/appConfig.ts")>();
	const set: Record<string, string> = {
		OPENID_PROVIDER_URL: "https://idp.invalid",
		OPENID_CLIENT_ID: "test-client",
		COOKIE_NAME: "sid",
	};
	return {
		...real,
		appConfig: new Proxy(real.appConfig, {
			get: (target, key) => set[key as string] ?? Reflect.get(target, key),
		}),
	};
});
const sealed = vi.hoisted(() => [] as string[]);
vi.mock("#lib/server/mcp/secretBox.ts", async (original) => {
	const real = await original<typeof import("#lib/server/mcp/secretBox.ts")>();
	return {
		...real,
		seal: (plaintext: string) => (sealed.push(plaintext), real.seal(plaintext)),
	};
});

const database = await import("#lib/server/database.ts");
const { findUser } = await import("./auth");
const { accessTokenFor, dropGrant, hasGrant, saveGrant } =
	await import("#lib/server/schedules/grants.ts");
const { open, seal } = await import("#lib/server/mcp/secretBox.ts");
const { testRequest } = await import("#lib/server/__tests__/testRequest.ts");
const { sha256 } = await import("#lib/utils/sha256.ts");
// `collections` is set once the database is.
await database.ready;
const { collections } = database;

const METADATA = {
	issuer: "https://idp.invalid",
	authorization_endpoint: "https://idp.invalid/authorize",
	token_endpoint: "https://idp.invalid/token",
	revocation_endpoint: "https://idp.invalid/revoke",
};
type Answer = () => Response | Promise<Response>;
const tokens =
	(over: object = {}): Answer =>
	() =>
		Response.json({
			access_token: "new",
			token_type: "bearer",
			refresh_token: "rotated",
			expires_in: 3600,
			...over,
		});
const failure =
	(status: number, error?: string): Answer =>
	() =>
		error ? Response.json({ error }, { status }) : new Response("<h1>Bad gateway</h1>", { status });
const unreachable: Answer = () => Promise.reject(new TypeError("fetch failed"));

let answer: Answer = tokens();
let discovery: Answer = () => Response.json(METADATA);
const sent: string[] = [];
const revoked: string[] = [];

beforeEach(() => {
	answer = tokens();
	discovery = () => Response.json(METADATA);
	sent.length = revoked.length = sealed.length = 0;
	vi.stubGlobal("fetch", async (input: string | URL, init?: { body?: URLSearchParams }) => {
		const url = String(input);
		if (url.includes("/.well-known/")) return discovery();
		const body = new URLSearchParams(init?.body);
		if (url.endsWith("/revoke")) {
			revoked.push(body.get("token") ?? "");
			return new Response(null, { status: 200 });
		}
		sent.push(body.get("refresh_token") ?? "");
		return answer();
	});
});
afterEach(async () => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	await collections.sessions.deleteMany({});
	await collections.semaphores.deleteMany({});
	await collections.scheduleGrants.deleteMany({});
});

const url = new URL("https://chat.invalid/");
/** A session of its own for each test: what a failed write keeps is kept by session. */
let secret = "";
let id = "";
async function session(expiresAt: Date, oauth: object = {}, userId?: ObjectId) {
	secret = crypto.randomUUID();
	id = await sha256(secret);
	await collections.sessions.insertOne({
		sessionId: id,
		...(userId ? { userId } : {}),
		oauth: { token: { value: "old", expiresAt }, refreshToken: "refresh", ...oauth },
		createdAt: new Date(),
		updatedAt: new Date(),
		expiresAt: addMinutes(new Date(), 60),
	} as never);
}
const soon = () => addMinutes(new Date(), 2);
const past = () => subMinutes(new Date(), 1);
const find = () => findUser(id, undefined, url);
const stored = async () => (await collections.sessions.findOne({ sessionId: id }))?.oauth;
const locks = () => collections.semaphores.countDocuments();
const away = (collection: "sessions" | "scheduleGrants") =>
	vi.spyOn(collections[collection], "updateOne").mockRejectedValue(new Error("database away"));

// First: the provider's metadata is kept once it has been read.
describe("a provider whose discovery fails", () => {
	it("does not end a sign-in that still has time", async () => {
		discovery = unreachable;
		await session(soon());
		expect(await find()).toMatchObject({
			invalidateSession: false,
			oauth: { token: { value: "old" } },
		});
	});
});

describe("a session's own refresh token", () => {
	it.each([
		["a 500 naming server_error", failure(500, "server_error")],
		["invalid_grant", failure(400, "invalid_grant")],
	])("ends the sign-in on %s", async (_name, refusal) => {
		answer = refusal;
		await session(soon());
		expect((await find()).invalidateSession).toBe(true);
	});

	it.each([
		["an unreachable provider", unreachable],
		["a plain 500", failure(500)],
		["a plain 502", failure(502)],
		["invalid_client", failure(401, "invalid_client")],
		["temporarily_unavailable", failure(503, "temporarily_unavailable")],
	])("goes on with a good token after %s, and gives no verdict after expiry", async (_n, a) => {
		answer = a;
		await session(soon());
		expect(await find()).toMatchObject({
			invalidateSession: false,
			oauth: { token: { value: "old" } },
		});
		await session(past());
		await expect(find()).rejects.toMatchObject({ name: "NoVerdictError" });
		expect(await stored()).toMatchObject({ refreshToken: "refresh" });
	});

	it("keeps what is unstored when the next refresh fails", async () => {
		answer = tokens({ expires_in: 180 });
		await session(soon());
		const write = away("sessions");
		await find();
		answer = unreachable;
		expect((await find()).oauth).toMatchObject({ refreshToken: "rotated" });
		write.mockRestore();
		answer = tokens({ refresh_token: "third" });
		await find();
		expect(await stored()).toMatchObject({ refreshToken: "third" });
	});

	it("keeps the refresh and id tokens an answer does not repeat", async () => {
		answer = tokens({ refresh_token: undefined });
		await session(soon(), { idToken: "id" });
		await find();
		expect(await stored()).toMatchObject({
			token: { value: "new" },
			refreshToken: "refresh",
			idToken: "id",
		});
	});

	it("never passes a token that has already run out as signed in", async () => {
		answer = tokens({ expires_in: 0 });
		await session(past());
		await expect(find()).rejects.toMatchObject({ name: "NoVerdictError" });
	});

	it.each([60, 30])("stays signed in on tokens that last %i seconds", async (seconds) => {
		answer = tokens({ expires_in: seconds });
		await session(past());
		for (let request = 0; request < 3; request++) {
			expect(await find()).toMatchObject({
				invalidateSession: false,
				oauth: { token: { value: "new" } },
			});
		}
	});

	it("gives a request that loses the lock the newer token kept here", async () => {
		await session(soon());
		away("sessions");
		await find();
		const both = await Promise.all([find(), find()]);
		expect(both.map((r) => r.oauth?.token.value)).toEqual(["new", "new"]);
	});

	it("holds an unstored answer sealed, and drops it at sign-out", async () => {
		await session(soon());
		away("sessions");
		await find();
		expect(sealed).toEqual(expect.arrayContaining(["new", "rotated", "refresh"]));
		expect(await locks()).toBe(1);

		const { POST } = await import("../../routes/logout/+server");
		await POST({
			locals: { sessionId: id },
			cookies: { delete: () => undefined },
			url,
		} as never).catch(() => undefined);
		expect(await locks()).toBe(0);
	});
});

const login = (userId: ObjectId, refresh: string, access = "login") =>
	saveGrant(userId, {
		refresh_token: refresh,
		access_token: access,
		expires_at: Math.floor(Date.now() / 1000) + 3600,
	} as never);
async function grant() {
	const userId = new ObjectId();
	await login(userId, "refresh");
	await collections.scheduleGrants.updateOne({ userId }, { $set: { accessExpiresAt: past() } });
	return userId;
}
const token = async (userId: ObjectId) =>
	open((await collections.scheduleGrants.findOne({ userId }))?.refreshSealed ?? "");
const hold = (userId: ObjectId) =>
	collections.semaphores.insertOne({
		key: `schedule.grant.refresh:${userId.toString()}`,
		createdAt: new Date(),
		updatedAt: new Date(),
		deleteAt: addMinutes(new Date(), 3),
	} as never);

describe("a request whose expired sign-in gets no verdict", () => {
	const request = (path: string, routeId: string, method = "GET") =>
		testRequest(async () => new Response("reached"), {
			path,
			method,
			routeId: routeId as never,
			headers: { cookie: `sid=${secret}`, origin: "http://localhost:5173" },
		});

	/** Signed in through the background grant, whose refresh now gets no verdict. */
	async function expired() {
		const userId = await grant();
		await session(past(), { refreshToken: undefined }, userId);
		answer = unreachable;
	}

	it.each([
		["/login", "/login", "GET"],
		["/login/callback", "/login/callback", "GET"],
		["/logout", "/logout", "POST"],
	])("reaches %s, and keeps the cookie and the session", async (path, routeId, method) => {
		await expired();
		const response = await request(path, routeId, method);
		expect(await response.text()).toBe("reached");
		expect(response.headers.get("set-cookie") ?? "").not.toContain("Max-Age=0");
		expect(await stored()).toMatchObject({ token: { value: "old" } });
	});

	it.each(["/healthcheck", "/.well-known/oauth-cimd"])("reaches %s", async (path) => {
		await expired();
		const response = await request(path, path);
		expect(await response.text()).toBe("reached");
	});

	it("gives a browser loading a page a way to sign in", async () => {
		await expired();
		const response = await testRequest(async () => new Response("reached"), {
			path: "/settings",
			routeId: "/settings" as never,
			headers: { cookie: `sid=${secret}`, accept: "text/html", "accept-language": "it" },
		});
		expect(response.status).toBe(503);
		expect(response.headers.get("retry-after")).toBe("30");
		expect(response.headers.get("content-type")).toContain("text/html");
		const html = await response.text();
		expect(html).toContain('href="/login"');
		expect(html).toContain("Accedi");
	});

	it("is answered 503 elsewhere, in the public API's format there", async () => {
		await expired();
		const page = await request("/settings", "/settings");
		expect(page.status).toBe(503);
		expect(page.headers.get("retry-after")).toBe("30");

		const api = await request("/api/v3/me", "/api/v3/me");
		expect(api.status).toBe(503);
		expect(api.headers.get("retry-after")).toBe("30");
		expect(api.headers.get("content-type")).toContain("application/problem+json");
		expect(await api.json()).toMatchObject({ code: "unavailable" });
	});
});

describe("a refresh that a sign-in overtakes", () => {
	/** Browser A's session, refreshed through the grant. */
	async function browserA() {
		const userId = await grant();
		await session(soon(), { refreshToken: undefined }, userId);
		return userId;
	}

	it("ends on the token of the sign-in made meanwhile on another browser", async () => {
		const userId = await browserA();
		// The sign-in gives up waiting for the refresh's lock and writes without it.
		answer = async () => {
			await login(userId, "newer", "login-b");
			return tokens()();
		};
		expect(await find()).toMatchObject({
			invalidateSession: false,
			oauth: { token: { value: "login-b" } },
		});
		expect(await stored()).toMatchObject({ token: { value: "login-b" } });
		expect(await token(userId)).toBe("newer");
		expect(revoked.sort()).toEqual(["refresh", "rotated"]);
		expect(await locks()).toBe(0);
	}, 15_000);

	it("does not write over a session token that changed since it was read", async () => {
		await browserA();
		answer = async () => {
			await collections.sessions.updateOne(
				{ sessionId: id },
				{ $set: { "oauth.token": { value: "theirs", expiresAt: addMinutes(new Date(), 60) } } }
			);
			return tokens()();
		};
		expect((await find()).oauth?.token.value).toBe("theirs");
		expect(await stored()).toMatchObject({ token: { value: "theirs" } });
	});
});

describe("a background grant", () => {
	it("is dropped on the revoked chain's answer", async () => {
		const userId = await grant();
		answer = failure(500, "server_error");
		await expect(accessTokenFor(userId)).rejects.toMatchObject({ name: "GrantRefusedError" });
		expect(await hasGrant(userId)).toBe(false);
	});

	it.each([
		["a plain 500", failure(500)],
		["a plain 502", failure(502)],
		["invalid_client", failure(401, "invalid_client")],
		["temporarily_unavailable", failure(400, "temporarily_unavailable")],
	])("stays after %s", async (_name, a) => {
		const userId = await grant();
		answer = a;
		await expect(accessTokenFor(userId)).rejects.toBeInstanceOf(Error);
		expect(await hasGrant(userId)).toBe(true);
	});

	it("takes a login's token while another process holds the lock", async () => {
		const userId = await grant();
		await hold(userId);
		await login(userId, "newer");
		expect(await token(userId)).toBe("newer");
	}, 15_000);

	it("is not dropped by the refusal of a token a login has replaced meanwhile", async () => {
		const userId = await grant();
		answer = async () => {
			await collections.scheduleGrants.updateOne(
				{ userId },
				{ $set: { refreshSealed: seal("newer") } }
			);
			return failure(400, "invalid_grant")();
		};
		await expect(accessTokenFor(userId)).rejects.not.toMatchObject({ name: "GrantRefusedError" });
		expect(await token(userId)).toBe("newer");
	});

	async function unstored() {
		const userId = await grant();
		const write = away("scheduleGrants");
		await accessTokenFor(userId);
		write.mockRestore();
		return userId;
	}

	it("revokes an unstored token too when it is dropped", async () => {
		const userId = await unstored();
		await dropGrant(userId);
		expect(revoked.sort()).toEqual(["refresh", "rotated"]);
		expect(await locks()).toBe(0);
	});

	it("revokes an unstored token too when a login replaces it", async () => {
		const userId = await unstored();
		await login(userId, "newer");
		expect(revoked.sort()).toEqual(["refresh", "rotated"]);
		expect(await locks()).toBe(0);
	});

	it("revokes and forgets an unstored token when the grant is found gone", async () => {
		const userId = await unstored();
		await collections.scheduleGrants.deleteMany({ userId });
		await expect(accessTokenFor(userId)).rejects.toMatchObject({ name: "GrantMissingError" });
		expect(revoked).toEqual(["rotated"]);
		expect(await locks()).toBe(0);
	});
});
