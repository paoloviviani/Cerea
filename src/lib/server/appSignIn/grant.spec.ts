/**
 * A sign-in and the background grant it was made over (ADR 0169, section 6): while the grant stays,
 * nothing an app sees changes; once it is gone, another one does not serve the old tokens. Also the
 * lock-free read of the grant's cached token.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestEvent, RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";

const provider = vi.hoisted(() => ({ refresh: vi.fn(), revoke: vi.fn() }));

vi.mock("#lib/server/auth.ts", async (original) => ({
	...(await original<typeof import("#lib/server/auth.ts")>()),
	loginEnabled: true,
	refreshOAuthToken: provider.refresh,
	revokeOAuthToken: provider.revoke,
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
const { acquireLock, releaseLock } = await import("#lib/migrations/lock.ts");
const { DELETE: stopBackgroundAccess } =
	await import("../../../routes/api/v2/user/schedule-grant/+server.ts");
const { resetAppSignInLimits } = await import("./limits.ts");
const { rotateRefresh } = await import("./store.ts");
const { allow, APP, exchange, makeCode, signIn } = await import("./testSignIn.ts");

let userId: ObjectId;
let seen: App.Locals | undefined;
const stub = (async ({ locals }) => {
	seen = { ...locals };
	return new Response("ok");
}) as RequestHandler;

const login = (id: ObjectId = userId, expiresIn = 3600) =>
	grants.saveGrant(id, {
		access_token: `gateway-${id}`,
		refresh_token: "idp-refresh",
		expires_at: Math.floor(Date.now() / 1000) + expiresIn,
		claims: () => ({ sub: "sub", aud: "a", exp: 0, iat: 0, iss: "i" }),
	});

const call = (token: string) =>
	testRequest(stub, {
		path: "/api/v3/me",
		routeId: "/api/v3/me" as RequestEvent["route"]["id"],
		headers: { authorization: `Bearer ${token}` },
	});
const refresh = (refreshToken: string) =>
	rotateRefresh({ refreshToken, clientId: APP, allowUser: allow });

/** Lets the cached gateway token run out, so that the next use refreshes. */
const expireCache = () =>
	collections.scheduleGrants.updateMany({}, { $set: { accessExpiresAt: new Date(0) } });

beforeAll(async () => {
	await ready;
});
beforeEach(async () => {
	seen = undefined;
	resetAppSignInLimits();
	provider.refresh.mockReset().mockImplementation(async () => ({
		access_token: "gateway-new",
		refresh_token: "idp-refresh-2",
		expires_at: Math.floor(Date.now() / 1000) + 3600,
	}));
	userId = (await createTestUser()).user._id;
	await login();
});
afterEach(async () => {
	await cleanupTestData();
	await collections.scheduleGrants.deleteMany({});
});

/** Both ways an app uses a sign-in answer that the user has to sign in again. */
async function expectRefused(tokens: { accessToken: string; refreshToken: string }) {
	const res = await call(tokens.accessToken);
	expect(res.status).toBe(401);
	expect(await res.json()).toMatchObject({ code: "reauth_required" });
	expect(await refresh(tokens.refreshToken)).toEqual({ ok: false });
}

async function expectServed(tokens: { accessToken: string; refreshToken: string }) {
	expect((await call(tokens.accessToken)).status).toBe(200);
	expect((await refresh(tokens.refreshToken)).ok).toBe(true);
}

describe("while the grant stays", () => {
	it("survives the grant's own refresh", async () => {
		const tokens = await signIn(userId);
		await expireCache();
		await expectServed(tokens);
		expect(provider.refresh).toHaveBeenCalledTimes(1);
	});

	it("survives another web login", async () => {
		const tokens = await signIn(userId);
		const before = await collections.scheduleGrants.findOne({});
		await login();
		const after = await collections.scheduleGrants.findOne({});
		expect(after?.generation).toBe(before?.generation);
		await expectServed(tokens);
	});

	it("is not touched by a login between the consent and the exchange, or after it", async () => {
		const made = await makeCode(userId);
		await login();
		const grant = await exchange(made);
		expect(grant.ok).toBe(true);
		await login();
		if (grant.ok) await expectServed(grant.tokens);
	});

	it("serves a grant and a sign-in from before the id, with no migration", async () => {
		await collections.scheduleGrants.updateMany({}, { $unset: { generation: "" } });
		const tokens = await signIn(userId);
		await login();
		await expectServed(tokens);
	});
});

describe("once the grant is gone", () => {
	it("stays refused after a new login, and a renewal brings the sign-in back", async () => {
		const tokens = await signIn(userId);
		await grants.dropGrant(userId);
		await expectRefused(tokens);
		await login();
		await expectRefused(tokens);
		const renewed = await signIn(userId, { renewId: new ObjectId(tokens.signInId) });
		expect(renewed.signInId).toBe(tokens.signInId);
		await expectServed(renewed);
	});

	it("is refused after the provider refused the grant and the user logged in again", async () => {
		const tokens = await signIn(userId);
		await expireCache();
		provider.refresh.mockRejectedValueOnce({ error: "invalid_grant" });
		expect((await call(tokens.accessToken)).status).toBe(401);
		expect(await collections.scheduleGrants.countDocuments()).toBe(0);
		await login();
		await expectRefused(tokens);
	});

	it("is refused after background access was stopped, then given again", async () => {
		const tokens = await signIn(userId);
		const locals = { user: { _id: userId }, sessionId: "s", isAdmin: false };
		await stopBackgroundAccess({ locals } as never);
		await expectRefused(tokens);
		await grants.enableScheduleUse(userId);
		await login();
		await expectRefused(tokens);
	});

	it("is not lost by schedules merely no longer using it", async () => {
		const tokens = await signIn(userId);
		// What deleting the last chat schedule does.
		await grants.stopScheduleUse(userId);
		await expectServed(tokens);
	});

	it("refuses a grant from before the id once it is replaced", async () => {
		await collections.scheduleGrants.updateMany({}, { $unset: { generation: "" } });
		const tokens = await signIn(userId);
		await grants.dropGrant(userId);
		await login();
		await expectRefused(tokens);
	});

	it("counts a grant that cannot be opened as gone, until a login replaces it", async () => {
		const tokens = await signIn(userId);
		// What another sealing key leaves behind.
		await collections.scheduleGrants.updateMany(
			{},
			{ $set: { refreshSealed: "unreadable", accessSealed: "unreadable" } }
		);
		await expectRefused(tokens);
		await login();
		await expectRefused(tokens);
		await expectServed(await signIn(userId, { renewId: new ObjectId(tokens.signInId) }));
	});

	it("makes no sign-in from a code consented over the old grant", async () => {
		const made = await makeCode(userId);
		await grants.dropGrant(userId);
		await login();
		expect((await exchange(made)).ok).toBe(false);
		expect(await collections.appSignIns.countDocuments()).toBe(0);
	});
});

describe("reading the grant for a bearer request", () => {
	const key = () => `schedule.grant.refresh:${userId.toString()}`;

	it("does not wait for the lock while the cached token is good, however many ask", async () => {
		const tokens = await signIn(userId);
		const lock = await acquireLock(key());
		if (!lock) throw new Error("no lock");
		try {
			const started = Date.now();
			const all = await Promise.all(Array.from({ length: 30 }, () => call(tokens.accessToken)));
			expect(all.map((res) => res.status)).toEqual(Array(30).fill(200));
			expect(Date.now() - started).toBeLessThan(2_500);
			expect(seen?.token).toBe(`gateway-${userId}`);
		} finally {
			await releaseLock(key(), lock);
		}
		expect(provider.refresh).not.toHaveBeenCalled();
	});

	it("waits briefly for a needed refresh, then uses the token that has not ended", async () => {
		const tokens = await signIn(userId);
		// Inside the leeway, not ended.
		await collections.scheduleGrants.updateMany(
			{},
			{ $set: { accessExpiresAt: new Date(Date.now() + 30_000) } }
		);
		const lock = await acquireLock(key());
		if (!lock) throw new Error("no lock");
		try {
			const started = Date.now();
			expect((await call(tokens.accessToken)).status).toBe(200);
			expect(Date.now() - started).toBeLessThan(10_000);
			await expireCache();
			expect((await call(tokens.accessToken)).status).toBe(503);
		} finally {
			await releaseLock(key(), lock);
		}
	}, 20_000);

	const expiresIn = (ms: number) =>
		collections.scheduleGrants.updateMany(
			{},
			{ $set: { accessExpiresAt: new Date(Date.now() + ms) } }
		);
	const isLive = async () =>
		(await collections.appSignIns.countDocuments({ revokedAt: { $exists: false } })) === 1;

	it("never hands out a token that ran out while it waited for the lock", async () => {
		const tokens = await signIn(userId);
		await expiresIn(2_000);
		const lock = await acquireLock(key());
		if (!lock) throw new Error("no lock");
		try {
			const res = await call(tokens.accessToken);
			expect(res.status).toBe(503);
			expect(await res.json()).toMatchObject({ code: "unavailable" });
		} finally {
			await releaseLock(key(), lock);
		}
		expect(await isLive()).toBe(true);
	}, 20_000);

	it.each([
		["cannot be reached", () => Promise.reject(new TypeError("fetch failed"))],
		["answers with no access token", () => Promise.resolve({})],
	])("keeps the cached token while it lasts when the provider %s", async (_, answer) => {
		const tokens = await signIn(userId);
		provider.refresh.mockImplementation(answer);
		// Inside the leeway, not ended.
		await expiresIn(30_000);
		expect((await call(tokens.accessToken)).status).toBe(200);
		expect(seen?.token).toBe(`gateway-${userId}`);
		expect(provider.refresh).toHaveBeenCalled();
		await expiresIn(1_000);
		expect((await call(tokens.accessToken)).status).toBe(503);
		expect(await isLive()).toBe(true);
	});

	it("refreshes once for two requests that both need it", async () => {
		const tokens = await signIn(userId);
		await expireCache();
		const both = await Promise.all([call(tokens.accessToken), call(tokens.accessToken)]);
		expect(both.map((res) => res.status)).toEqual([200, 200]);
		expect(provider.refresh).toHaveBeenCalledTimes(1);
	});
});
