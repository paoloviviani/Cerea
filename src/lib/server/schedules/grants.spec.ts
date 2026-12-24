/**
 * The per-person background grant shared by browser sessions and scheduled runs: what a login
 * writes, how a rotation race is avoided (the IdP here really refuses a refresh token it has
 * already rotated), what a refused grant does, and that the path for an IdP that issues no refresh
 * token is the one it always was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { collections, ready } from "#lib/server/database.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { open } from "#lib/server/mcp/secretBox.ts";

/** An identity provider that rotates refresh tokens and refuses one it has already rotated. */
const idp = vi.hoisted(() => ({
	current: "rt-1",
	n: 0,
	calls: [] as string[],
	refuse: false,
	/** The OAuth error the IdP answers a refresh with when `refuse` is set. */
	refuseWith: "invalid_grant",
	/** The subject an id_token on a refresh carries (undefined: none). */
	sub: undefined as string | undefined,
	revoked: [] as string[],
}));

/** Runs once, just before the next lock is taken. */
const beforeLock = vi.hoisted(() => ({ run: undefined as (() => Promise<unknown>) | undefined }));
vi.mock("#lib/migrations/lock.ts", async (original) => {
	const real = await original<typeof import("#lib/migrations/lock.ts")>();
	return {
		...real,
		acquireLock: async (key: string) => {
			const run = beforeLock.run;
			beforeLock.run = undefined;
			await run?.();
			return real.acquireLock(key);
		},
	};
});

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
// The IdP is faked below the app's own OIDC code (`openid-client`'s discovery, refresh and
// revocation calls), so the real `getOIDCClient`, `refreshOAuthToken` and `revokeOAuthToken` run.
vi.mock("openid-client", async (original) => {
	const real = await original<typeof import("openid-client")>();
	return {
		...real,
		discovery: async () =>
			new real.Configuration(
				{
					issuer: "https://idp.invalid",
					revocation_endpoint: "https://idp.invalid/revoke",
					scopes_supported: [],
				},
				"client"
			),
		refreshTokenGrant: async (_config: unknown, presented: string) => {
			idp.calls.push(presented);
			await new Promise((r) => setTimeout(r, 40));
			// openid-client reads error bodies on 4xx only: a 500 arrives as the response itself.
			if (idp.refuse && idp.refuseWith === "server_error") {
				throw Object.assign(new Error("unexpected HTTP response status code"), {
					name: "ClientError",
					cause: Response.json({ error: idp.refuseWith }, { status: 500 }),
				});
			}
			if (idp.refuse || presented !== idp.current) {
				throw Object.assign(new Error(idp.refuseWith), {
					name: "ResponseBodyError",
					error: idp.refuseWith,
				});
			}
			idp.n += 1;
			idp.current = `rt-${idp.n + 1}`;
			return {
				access_token: `at-${idp.n}`,
				token_type: "bearer",
				refresh_token: idp.current,
				expires_in: 3600,
				expiresIn: () => 3600,
				...(idp.sub
					? { id_token: "x.y.z", claims: () => ({ sub: idp.sub }) }
					: { claims: () => undefined }),
			};
		},
		tokenRevocation: async (_config: unknown, token: string) => {
			idp.revoked.push(token);
		},
	};
});

import { findUser } from "#lib/server/auth.ts";
import { updateUser } from "../../../routes/login/callback/updateUser";
import {
	accessTokenFor,
	hasGrant,
	leewayFor,
	NEEDS_GRANT,
	scheduleAccessIssue,
	scheduleGrantUsable,
	SIGN_IN_AGAIN,
	stopScheduleUse,
} from "./grants";

await ready;

const cookies = { set: vi.fn(), get: vi.fn(), delete: vi.fn() } as never;
const claims = { preferred_username: "ada", name: "Ada", sub: "sub-ada" };
const url = new URL("http://localhost/");

function tokens(refresh: string | undefined, access: string, ageMs = 3600_000) {
	return {
		access_token: access,
		...(refresh ? { refresh_token: refresh } : {}),
		expires_at: Math.floor((Date.now() + ageMs) / 1000),
		claims: () => ({}),
	} as never;
}

async function login(
	over: { refresh?: string; access?: string; sessionId?: string; ageMs?: number } = {}
) {
	const sessionId = over.sessionId ?? `s-${new ObjectId().toString()}`;
	await updateUser({
		userData: claims,
		token: tokens(over.refresh ?? "rt-1", over.access ?? "at-login", over.ageMs),
		locals: { sessionId, isAdmin: false },
		cookies,
	});
	// `updateUser` re-keys the session by a fresh secret: find it by its owner.
	const user = await collections.users.findOne({ hfUserId: "sub-ada" });
	if (!user) throw new Error("the login made no user");
	const sessions = await collections.sessions.find({ userId: user._id }).toArray();
	return { user, sessions };
}

beforeEach(async () => {
	await cleanupTestData();
	await collections.scheduleGrants.deleteMany({});
	await collections.schedules.deleteMany({});
	idp.current = "rt-1";
	idp.n = 0;
	idp.calls = [];
	idp.refuse = false;
	idp.refuseWith = "invalid_grant";
	idp.sub = undefined;
	idp.revoked = [];
});

async function chatSchedule(userId: ObjectId, name = "s") {
	const _id = new ObjectId();
	await collections.schedules.insertOne({
		_id,
		userId,
		kind: "chat",
		name,
		target: {},
		prompt: "p",
		recurrence: { type: "daily", at: "09:00" },
		timezone: "UTC",
		anchorAt: new Date(),
		enabled: true,
		nextRunAt: new Date(Date.now() + 3600_000),
		consecutiveFailures: 0,
		firedCount: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}

describe("what a login writes", () => {
	it("keeps the refresh token sealed as the person's grant, with its subject, and gives the session none of its own", async () => {
		const { user, sessions } = await login({ refresh: "rt-1" });

		const grant = await collections.scheduleGrants.findOne({ userId: user._id });
		expect(open(grant?.refreshSealed ?? "")).toBe("rt-1");
		expect(grant?.refreshSealed).not.toContain("rt-1");
		expect(grant).toMatchObject({ sub: "sub-ada" });
		expect(grant?.issuedAt).toBeInstanceOf(Date);
		expect(sessions).toHaveLength(1);
		expect(sessions[0].oauth?.refreshToken).toBeUndefined();
		expect(sessions[0].oauth?.token?.value).toBe("at-login");
	});

	it("the newest login's refresh token replaces the older one, whatever other device holds", async () => {
		await login({ refresh: "rt-1" });
		const { user, sessions } = await login({ refresh: "rt-9", access: "at-9" });

		expect(await collections.scheduleGrants.countDocuments({ userId: user._id })).toBe(1);
		const grant = await collections.scheduleGrants.findOne({ userId: user._id });
		expect(open(grant?.refreshSealed ?? "")).toBe("rt-9");
		expect(open(grant?.accessSealed ?? "")).toBe("at-9");
		expect(sessions).toHaveLength(2);
		expect(sessions.every((s) => s.oauth?.refreshToken === undefined)).toBe(true);
		// The older chain is revoked at the IdP, after the person's other sessions were moved onto the
		// newer access token (revoking a refresh token kills the access token issued from it).
		expect(idp.revoked).toEqual(["rt-1"]);
		const first = await collections.sessions.findOne({
			_id: sessions.find((x) => x.oauth?.token.value === "at-9")?._id,
		});
		expect(first).toBeTruthy();
		expect(sessions.every((x) => x.oauth?.token?.value === "at-9")).toBe(true);
	});

	it("a login gives scheduled chats the grant again after they were stopped", async () => {
		const { user } = await login({ refresh: "rt-1" });
		await stopScheduleUse(user._id);
		expect(await scheduleGrantUsable(user._id)).toBe(false);
		await login({ refresh: "rt-2" });
		expect(await scheduleGrantUsable(user._id)).toBe(true);
	});

	it("an IdP that issues no refresh token leaves no grant, and the session is exactly what it was", async () => {
		const { user, sessions } = await login({ refresh: "" });

		expect(await hasGrant(user._id)).toBe(false);
		expect(sessions[0].oauth).toMatchObject({ token: { value: "at-login" } });
		expect(sessions[0].oauth?.refreshToken).toBeFalsy();
		// And an expired session of such a person ends, as it always did.
		await collections.sessions.updateOne(
			{ _id: sessions[0]._id },
			{ $set: { "oauth.token.expiresAt": new Date(Date.now() - 1000) } }
		);
		const found = await findUser(sessions[0].sessionId, undefined, url);
		expect(found).toMatchObject({ user: null, invalidateSession: true });
		expect(idp.calls).toEqual([]);
	});

	it("without CHAT_SECRET_KEY the grant cannot be kept, and the session keeps its own refresh token", async () => {
		const saved = process.env.CHAT_SECRET_KEY;
		delete process.env.CHAT_SECRET_KEY;
		try {
			const { user, sessions } = await login({ refresh: "rt-own" });
			expect(await hasGrant(user._id)).toBe(false);
			expect(sessions[0].oauth?.refreshToken).toBe("rt-own");
		} finally {
			process.env.CHAT_SECRET_KEY = saved;
		}
	});
});

describe("refreshing without a stale token", () => {
	/** Two browser sessions of one person, both about to run out of access. */
	async function twoSessionsNearExpiry() {
		await login({ refresh: "rt-1", access: "at-a", ageMs: 2 * 60_000 });
		const { user, sessions } = await login({ refresh: "rt-1", access: "at-b", ageMs: 2 * 60_000 });
		// The second login replaced the grant with the same token; the IdP knows only "rt-1".
		return { user, sessions };
	}

	it("two sessions and a scheduled run asking at once share one refresh: nobody presents a rotated token", async () => {
		const { user, sessions } = await twoSessionsNearExpiry();
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);

		const [a, b, run] = await Promise.all([
			findUser(sessions[0].sessionId, undefined, url),
			findUser(sessions[1].sessionId, undefined, url),
			accessTokenFor(user._id),
		]);

		expect(a.invalidateSession).toBe(false);
		expect(b.invalidateSession).toBe(false);
		expect(idp.calls).toEqual(["rt-1"]);
		expect(a.oauth?.token?.value).toBe("at-1");
		expect(b.oauth?.token?.value).toBe("at-1");
		expect(run.value).toBe("at-1");
		const grant = await collections.scheduleGrants.findOne({ userId: user._id });
		expect(open(grant?.refreshSealed ?? "")).toBe("rt-2");
	});

	it("the next refresh, by anyone, uses the rotated token and rotates again", async () => {
		const { user } = await twoSessionsNearExpiry();
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		await accessTokenFor(user._id);
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		expect((await accessTokenFor(user._id)).value).toBe("at-2");
		expect(idp.calls).toEqual(["rt-1", "rt-2"]);
	});

	it("a session reuses the access token a run just refreshed, instead of refreshing again", async () => {
		const { user, sessions } = await twoSessionsNearExpiry();
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		await accessTokenFor(user._id);
		const found = await findUser(sessions[0].sessionId, undefined, url);
		expect(found.oauth?.token?.value).toBe("at-1");
		expect(idp.calls).toEqual(["rt-1"]);
	});
});

describe("a session that keeps its own refresh token", () => {
	it("takes the token another request just refreshed, and does not spend the old one", async () => {
		const saved = process.env.CHAT_SECRET_KEY;
		delete process.env.CHAT_SECRET_KEY;
		try {
			const { sessions } = await login({ refresh: "rt-1", ageMs: 2 * 60_000 });
			let other: Awaited<ReturnType<typeof findUser>> | undefined;
			beforeLock.run = async () => {
				other = await findUser(sessions[0].sessionId, undefined, url);
			};
			const found = await findUser(sessions[0].sessionId, undefined, url);

			expect(other?.oauth?.token?.value).toBe("at-1");
			expect(found).toMatchObject({ invalidateSession: false });
			expect(found.oauth?.token?.value).toBe("at-1");
			expect(idp.calls).toEqual(["rt-1"]);
		} finally {
			process.env.CHAT_SECRET_KEY = saved;
		}
	});
});

describe("signing in again on the same browser", () => {
	it("drops the tokens kept for the session it replaces", async () => {
		const saved = process.env.CHAT_SECRET_KEY;
		delete process.env.CHAT_SECRET_KEY;
		try {
			const { sessions } = await login({ refresh: "rt-1", ageMs: 2 * 60_000 });
			const { sessionId } = sessions[0];
			const write = vi
				.spyOn(collections.sessions, "updateOne")
				.mockRejectedValue(new Error("database away"));
			await findUser(sessionId, undefined, url);
			write.mockRestore();
			const kept = { key: `oauth.token.refresh:${sessionId}` };
			expect(await collections.semaphores.countDocuments(kept)).toBe(1);

			await login({ refresh: "rt-9", sessionId });
			expect(await collections.semaphores.countDocuments(kept)).toBe(0);
		} finally {
			process.env.CHAT_SECRET_KEY = saved;
		}
	});
});

describe("a refused grant", () => {
	it("ends the session, drops the grant, revokes it at the IdP; the chat schedules stay enabled", async () => {
		const { user, sessions } = await login({ refresh: "rt-1", ageMs: 60_000 });
		const a = await chatSchedule(user._id, "a");
		const b = await chatSchedule(user._id, "b");
		idp.refuse = true;
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);

		const found = await findUser(sessions[0].sessionId, undefined, url);

		expect(found).toMatchObject({ user: null, invalidateSession: true });
		expect(await hasGrant(user._id)).toBe(false);
		expect(idp.revoked).toEqual(["rt-1"]);
		for (const _id of [a, b]) {
			const row = await collections.schedules.findOne({ _id });
			expect(row?.enabled).toBe(true);
			expect(row?.nextRunAt).not.toBeNull();
			expect(row?.disabledReason).toBeUndefined();
		}
	});

	it("the next login restores the grant and the schedules never went off", async () => {
		const { user } = await login({ refresh: "rt-1", ageMs: 60_000 });
		const _id = await chatSchedule(user._id);
		idp.refuse = true;
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		await expect(accessTokenFor(user._id)).rejects.toThrow(SIGN_IN_AGAIN);
		// While the grant is gone the warning is derived, not stored.
		expect(await scheduleAccessIssue(user._id)).toBe(NEEDS_GRANT);

		idp.refuse = false;
		await login({ refresh: "rt-new" });
		expect(await hasGrant(user._id)).toBe(true);
		expect(await scheduleAccessIssue(user._id)).toBeNull();
		expect((await collections.schedules.findOne({ _id }))?.enabled).toBe(true);
	});

	it("an IdP that cannot be reached is an ordinary error: the grant and the schedules stay", async () => {
		const { user } = await login({ refresh: "rt-1" });
		const _id = await chatSchedule(user._id);
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		const mod = await import("#lib/server/auth.ts");
		const spy = vi
			.spyOn(mod, "refreshOAuthToken")
			.mockRejectedValue(new Error("connect ECONNREFUSED"));
		await expect(accessTokenFor(user._id)).rejects.toThrow("ECONNREFUSED");
		spy.mockRestore();
		expect(await hasGrant(user._id)).toBe(true);
		expect((await collections.schedules.findOne({ _id }))?.enabled).toBe(true);
	});
});

describe("a dead chain, a changed subject, a busy lock and short-lived tokens", () => {
	async function nearExpiry(refresh = "rt-1") {
		const { user, sessions } = await login({ refresh, ageMs: 120_000 });
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		return { user, sessions };
	}

	it.each(["invalid_grant", "server_error"])(
		"a refusal (%s) means the chain is dead: dropped, schedules stay on",
		async (error) => {
			const { user, sessions } = await nearExpiry();
			const _id = await chatSchedule(user._id);
			idp.refuse = true;
			idp.refuseWith = error;

			const found = await findUser(sessions[0].sessionId, undefined, url);

			expect(found.invalidateSession).toBe(true);
			expect(await hasGrant(user._id)).toBe(false);
			expect((await collections.schedules.findOne({ _id }))?.enabled).toBe(true);
		}
	);

	it.each(["invalid_client", "temporarily_unavailable"])(
		"%s says nothing about the grant: it stays",
		async (error) => {
			const { user } = await nearExpiry();
			idp.refuse = true;
			idp.refuseWith = error;

			await expect(accessTokenFor(user._id)).rejects.toThrow(error);
			expect(await hasGrant(user._id)).toBe(true);
		}
	);

	it("a refresh that names another subject than the login did drops the grant", async () => {
		const { user } = await nearExpiry();
		const _id = await chatSchedule(user._id);
		idp.sub = "someone-else";

		await expect(accessTokenFor(user._id)).rejects.toThrow(SIGN_IN_AGAIN);

		expect(await hasGrant(user._id)).toBe(false);
		expect((await collections.schedules.findOne({ _id }))?.enabled).toBe(true);
	});

	it("the same subject is fine", async () => {
		const { user } = await nearExpiry();
		idp.sub = "sub-ada";
		expect((await accessTokenFor(user._id)).value).toBe("at-1");
		expect(await hasGrant(user._id)).toBe(true);
	});

	it("a busy lock does not end a session whose token is still good, and waits only briefly", async () => {
		const { user, sessions } = await login({ refresh: "rt-1", ageMs: 4 * 60_000 });
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		const key = `schedule.grant.refresh:${user._id.toString()}`;
		await collections.semaphores.insertOne({
			_id: new ObjectId(),
			key,
			createdAt: new Date(),
			updatedAt: new Date(),
			deleteAt: new Date(Date.now() + 60_000),
		} as never);

		const started = Date.now();
		const found = await findUser(sessions[0].sessionId, undefined, url);

		expect(found.invalidateSession).toBe(false);
		expect(found.user?._id.equals(user._id)).toBe(true);
		expect(Date.now() - started).toBeLessThan(8_000);
		expect(idp.calls).toEqual([]);
		expect(await hasGrant(user._id)).toBe(true);

		// Once the token has run out the request fails: a held lock says nothing about the sign-in.
		await collections.sessions.updateOne(
			{ _id: sessions[0]._id },
			{ $set: { "oauth.token.expiresAt": new Date(Date.now() - 1000) } }
		);
		await expect(findUser(sessions[0].sessionId, undefined, url)).rejects.toThrow(
			"Another refresh"
		);
		expect(await hasGrant(user._id)).toBe(true);
		await collections.semaphores.deleteMany({ key });
	}, 30_000);

	it.each([
		["the database", () => vi.spyOn(collections.semaphores, "insertOne")],
		[
			"the identity provider",
			async () => vi.spyOn(await import("#lib/server/auth.ts"), "refreshOAuthToken"),
		],
	])(
		"fails the request, without signing out, when %s is away and the token has expired",
		async (_name, target) => {
			const { user, sessions } = await nearExpiry();
			await collections.sessions.updateOne(
				{ _id: sessions[0]._id },
				{ $set: { "oauth.token.expiresAt": new Date(Date.now() - 1000) } }
			);
			const spy = (await target()).mockRejectedValue(new Error("it is away") as never);
			await expect(findUser(sessions[0].sessionId, undefined, url)).rejects.toThrow("it is away");
			spy.mockRestore();
			expect(await hasGrant(user._id)).toBe(true);
		}
	);

	it("an IdP that fails to answer keeps a session's good token, and does not touch the grant", async () => {
		const { user, sessions } = await login({ refresh: "rt-1", ageMs: 4 * 60_000 });
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		const client = await import("#lib/server/auth.ts");
		const spy = vi.spyOn(client, "refreshOAuthToken").mockRejectedValue(new Error("ECONNRESET"));
		const found = await findUser(sessions[0].sessionId, undefined, url);
		spy.mockRestore();
		expect(found.invalidateSession).toBe(false);
		expect(await hasGrant(user._id)).toBe(true);
	});

	it("sizes the leeway to the token's life: never more than half of it", () => {
		expect(leewayFor(5 * 60_000, 3600_000)).toBe(5 * 60_000);
		expect(leewayFor(5 * 60_000, 300_000)).toBe(150_000);
		expect(leewayFor(60_000, 90_000)).toBe(45_000);
		expect(leewayFor(60_000, undefined)).toBe(60_000);
	});

	it("a short-lived token with time to spare is reused, not refreshed on every request", async () => {
		const { user, sessions } = await login({ refresh: "rt-1", ageMs: 300_000 });
		// Four minutes of a five-minute life left: the session's own check (under 5 minutes) fires...
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() + 240_000) } }
		);
		await collections.sessions.updateOne(
			{ _id: sessions[0]._id },
			{ $set: { "oauth.token.expiresAt": new Date(Date.now() + 240_000) } }
		);
		await findUser(sessions[0].sessionId, undefined, url);
		await findUser(sessions[0].sessionId, undefined, url);
		// ... but the grant's cache is good for another two and a half minutes: the IdP is not asked.
		expect(idp.calls).toEqual([]);
		// With two minutes left it is time.
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() + 120_000) } }
		);
		await findUser(sessions[0].sessionId, undefined, url);
		expect(idp.calls).toEqual(["rt-1"]);
	});
});

describe("short-lived access tokens", () => {
	afterEach(() => vi.useRealTimers());

	it.each([60, 90])("of %i seconds keep the sign-in, at once and later", async (seconds) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { user, sessions } = await login({ refresh: "rt-1", ageMs: seconds * 1000 });
		const signedInAt = Date.now();
		for (const after of [0, 40, 50]) {
			vi.setSystemTime(signedInAt + after * 1000);
			const found = await findUser(sessions[0].sessionId, undefined, url);
			expect(found.invalidateSession).toBe(false);
			expect(found.user?._id.equals(user._id)).toBe(true);
			expect(found.oauth?.token.expiresAt.getTime()).toBeGreaterThan(Date.now());
		}
	});

	it("keep the sign-in when the session's copy has run out and the grant's token is the same", async () => {
		const { user, sessions } = await login({ refresh: "rt-1" });
		await collections.sessions.updateOne(
			{ _id: sessions[0]._id },
			{ $set: { "oauth.token.expiresAt": new Date(Date.now() - 1000) } }
		);
		const found = await findUser(sessions[0].sessionId, undefined, url);
		expect(found.invalidateSession).toBe(false);
		expect(found.user?._id.equals(user._id)).toBe(true);
		expect(found.oauth?.token.value).toBe("at-login");
		expect(found.oauth?.token.expiresAt.getTime()).toBeGreaterThan(Date.now());
	});
});

describe("a refresh whose tokens cannot be stored", () => {
	const away = () =>
		vi.spyOn(collections.scheduleGrants, "updateOne").mockRejectedValue(new Error("database away"));

	async function nearExpiry() {
		const { user, sessions } = await login({ refresh: "rt-1", ageMs: 120_000 });
		await collections.scheduleGrants.updateOne(
			{ userId: user._id },
			{ $set: { accessExpiresAt: new Date(Date.now() - 1000) } }
		);
		return { user, sessions };
	}
	const storedToken = async (userId: ObjectId) =>
		open((await collections.scheduleGrants.findOne({ userId }))?.refreshSealed ?? "");
	const locks = (userId: ObjectId) =>
		collections.semaphores.countDocuments({
			key: `schedule.grant.refresh:${userId.toString()}`,
		});

	it("serves two requests with one grant call, and stores the answer when it can", async () => {
		const { user, sessions } = await nearExpiry();
		const write = away();

		expect((await accessTokenFor(user._id)).value).toBe("at-1");
		const found = await findUser(sessions[0].sessionId, undefined, url);
		expect(found).toMatchObject({ invalidateSession: false, oauth: { token: { value: "at-1" } } });
		expect(idp.calls).toEqual(["rt-1"]);
		// No other process may refresh while the database has the spent token.
		expect(await locks(user._id)).toBe(1);

		write.mockRestore();
		expect((await accessTokenFor(user._id)).value).toBe("at-1");
		expect(idp.calls).toEqual(["rt-1"]);
		expect(await storedToken(user._id)).toBe("rt-2");
		expect(await locks(user._id)).toBe(0);
	});

	it("refreshes again with the kept token, and stores over the one the database still has", async () => {
		const { user } = await nearExpiry();
		const write = away();
		await accessTokenFor(user._id);
		const later = new Date(Date.now() + 3600_000);
		expect((await accessTokenFor(user._id, { now: later })).value).toBe("at-2");
		expect(idp.calls).toEqual(["rt-1", "rt-2"]);

		write.mockRestore();
		expect((await accessTokenFor(user._id)).value).toBe("at-2");
		expect(await storedToken(user._id)).toBe("rt-3");
		expect(await locks(user._id)).toBe(0);
	});

	it("is replaced by a login, which does not wait for the held lock", async () => {
		const { user } = await nearExpiry();
		const write = away();
		await accessTokenFor(user._id);
		write.mockRestore();

		await login({ refresh: "rt-9", access: "at-9" });
		expect((await accessTokenFor(user._id)).value).toBe("at-9");
		expect(await storedToken(user._id)).toBe("rt-9");
		expect(await locks(user._id)).toBe(0);
	});
});

describe("signing out", () => {
	it("one device's logout deletes its session and keeps the grant", async () => {
		const { POST } = await import("../../../routes/logout/+server");
		const { user, sessions } = await login({ refresh: "rt-1" });
		await login({ refresh: "rt-2" });

		const deleted: string[] = [];
		await POST({
			locals: { sessionId: sessions[0].sessionId, isAdmin: false },
			cookies: { set: vi.fn(), get: vi.fn(), delete: (name: string) => void deleted.push(name) },
			url,
		} as never).catch(() => undefined);
		// What this browser learned about background access goes with the person who signed out.
		expect(deleted).toContain("hfChat-bgAccess");

		expect(await collections.sessions.countDocuments({ sessionId: sessions[0].sessionId })).toBe(0);
		expect(await hasGrant(user._id)).toBe(true);
		expect(
			open((await collections.scheduleGrants.findOne({ userId: user._id }))?.refreshSealed ?? "")
		).toBe("rt-2");
	});
});

describe("a person without an account here", () => {
	it("has no grant to refresh", async () => {
		const stranger = (await createTestUser()).user;
		await expect(accessTokenFor(stranger._id)).rejects.toThrow(/Sign in again/);
	});
});
