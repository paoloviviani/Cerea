/**
 * Codes and tokens (ADR 0169, section 5): single use, bindings, rotation and its races, the retry
 * window, reuse, idleness, the cap, revocation and the ended signal.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

import { collections, ready } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { Bus, setBusForTests } from "#lib/server/bus/index.ts";
import { cleanupTestData, createTestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import {
	exchangeCode,
	listAppSignIns,
	revokeByToken,
	rotateRefresh,
	touchAppSignIn,
	useAccessToken,
	endOwnAppSignIn,
	type Grant,
	type TokenPair,
} from "./store.ts";
import { onAppSignInEnded } from "./ended.ts";
import { hashSecret } from "./secrets.ts";
import { allow, APP, exchange, makeCode, REDIRECT, signIn } from "./testSignIn.ts";

let userId: ObjectId;
const row = (id: string) => collections.appSignIns.findOne({ _id: new ObjectId(id) });
const alive = async (tokens: TokenPair) => !(await row(tokens.signInId))?.revokedAt;
const refresh = (tokens: TokenPair, clientId = APP) =>
	rotateRefresh({ refreshToken: tokens.refreshToken, clientId, allowUser: allow });
const must = (grant: Grant): TokenPair => {
	if (!grant.ok) throw new Error("refused");
	return grant.tokens;
};

beforeAll(async () => {
	await ready;
	await collections.appSignIns.createIndex({ familyHash: 1 }, { unique: true, sparse: true });
});
beforeEach(async () => {
	userId = (await createTestUser()).user._id;
});
afterEach(async () => {
	vi.useRealTimers();
	await cleanupTestData();
	setBusForTests(undefined);
});

const later = (ms: number) => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(Date.now() + ms);
};

describe("codes", () => {
	it("makes a sign-in once, with tokens kept only as hashes", async () => {
		const tokens = await signIn(userId);
		expect(tokens.accessToken).toMatch(/^cerea_at_/);
		expect(tokens.refreshToken).toMatch(/^cerea_rt_/);
		expect(tokens.expiresIn).toBeGreaterThan(890);
		expect(tokens.expiresIn).toBeLessThanOrEqual(900);
		const stored = JSON.stringify([
			await collections.appSignIns.find().toArray(),
			await collections.appSignInRequests.find().toArray(),
		]);
		expect(stored).not.toContain(tokens.accessToken);
		expect(stored).not.toContain(tokens.refreshToken);
		expect((await row(tokens.signInId))?.accessHash).toBe(hashSecret(tokens.accessToken));
	});

	it("is single use, and a second use ends what the first made", async () => {
		const made = await makeCode(userId);
		expect(await collections.appSignInRequests.findOne({ _id: made.code })).toBeNull();
		const tokens = must(await exchange(made));
		expect((await exchange(made)).ok).toBe(false);
		expect(await alive(tokens)).toBe(false);
		expect(await useAccessToken(tokens.accessToken)).toBeNull();
		expect((await refresh(tokens)).ok).toBe(false);
	});

	it("gives at most one sign-in to two exchanges at once, and leaves it ended", async () => {
		for (let i = 0; i < 5; i++) {
			const made = await makeCode(userId);
			const results = await Promise.all([exchange(made), exchange(made)]);
			const won = results.filter((r) => r.ok);
			expect(won.length).toBeLessThanOrEqual(1);
			// A code presented twice leaves nothing usable, whichever finished first.
			for (const r of won) {
				if (r.ok) expect(await useAccessToken(r.tokens.accessToken)).toBeNull();
			}
		}
		expect(await listAppSignIns(userId)).toEqual([]);
	});

	it("lasts 60 seconds", async () => {
		const made = await makeCode(userId);
		later(61_000);
		expect((await exchange(made)).ok).toBe(false);
	});

	it.each([
		["another client_id", { clientId: "Other app" }],
		["another redirect_uri", { redirectUri: "http://127.0.0.1:53124/callback" }],
		["a wrong verifier", { verifier: "b".repeat(43) }],
		["a short verifier", { verifier: "b" }],
	])("refuses %s, and is spent by the try", async (_, change) => {
		const made = await makeCode(userId);
		const bad = await exchangeCode({
			...made,
			clientId: APP,
			redirectUri: REDIRECT,
			allowUser: allow,
			...change,
		});
		expect(bad.ok).toBe(false);
		expect((await exchange(made)).ok).toBe(false);
		expect(await listAppSignIns(userId)).toEqual([]);
	});

	it("refuses an unknown code, and one whose account is gone or merged away", async () => {
		expect((await exchange({ code: "nope", verifier: "v".repeat(43) })).ok).toBe(false);
		const made = await makeCode(userId);
		await collections.users.updateOne({ _id: userId }, { $set: { mergedInto: new ObjectId() } });
		expect((await exchange(made)).ok).toBe(false);
	});

	it("asks the per-user limit before spending the code", async () => {
		const made = await makeCode(userId);
		const limited = await exchangeCode({
			...made,
			clientId: APP,
			redirectUri: REDIRECT,
			allowUser: () => false,
		});
		expect(limited).toEqual({ ok: false, limited: true });
		expect((await exchange(made)).ok).toBe(true);
	});
});

describe("renewing a sign-in", () => {
	it("replaces the tokens of the same row, ends the old ones and moves authTime", async () => {
		const old = await signIn(userId, { authTime: new Date(Date.now() - 10 * 86_400_000) });
		const authTime = new Date();
		const renewed = await signIn(userId, { renewId: new ObjectId(old.signInId), authTime });
		expect(renewed.signInId).toBe(old.signInId);
		expect(await collections.appSignIns.countDocuments()).toBe(1);
		expect((await row(renewed.signInId))?.authTime).toEqual(authTime);
		expect(await useAccessToken(old.accessToken)).toBeNull();
		expect((await refresh(old)).ok).toBe(false);
		// The old refresh token is of an ended family: it does not end the renewed sign-in.
		expect(await useAccessToken(renewed.accessToken)).not.toBeNull();
	});

	it("does not renew someone else's, or an ended one", async () => {
		const mine = await signIn(userId);
		const other = (await createTestUser()).user._id;
		const stolen = await exchange(await makeCode(other, { renewId: new ObjectId(mine.signInId) }));
		expect(stolen.ok).toBe(false);
		expect(await useAccessToken(mine.accessToken)).not.toBeNull();
		await endOwnAppSignIn(userId, mine.signInId);
		const revived = await exchange(
			await makeCode(userId, { renewId: new ObjectId(mine.signInId) })
		);
		expect(revived.ok).toBe(false);
	});
});

describe("refresh", () => {
	it("rotates every time", async () => {
		const first = await signIn(userId);
		const second = must(await refresh(first));
		const third = must(await refresh(second));
		expect(new Set([first.refreshToken, second.refreshToken, third.refreshToken]).size).toBe(3);
		expect(await useAccessToken(first.accessToken)).toBeNull();
		expect(await useAccessToken(third.accessToken)).not.toBeNull();
	});

	it("repeats a lost answer once the new pair is unused, within 30 seconds", async () => {
		const first = await signIn(userId);
		const lost = must(await refresh(first));
		later(20_000);
		const again = must(await refresh(first));
		expect(await useAccessToken(lost.accessToken)).toBeNull();
		expect(await useAccessToken(again.accessToken)).not.toBeNull();
		expect(await alive(first)).toBe(true);
	});

	it("does not reopen the window with each repeat", async () => {
		const first = await signIn(userId);
		must(await refresh(first));
		later(20_000);
		must(await refresh(first));
		later(20_000);
		expect((await refresh(first)).ok).toBe(false);
		expect(await alive(first)).toBe(false);
	});

	it.each([
		[
			"the new access token was used",
			async (t: TokenPair) => void (await useAccessToken(t.accessToken)),
		],
		["the new refresh token was used", async (t: TokenPair) => void must(await refresh(t))],
		["30 seconds have passed", async () => later(31_000)],
	])("ends the sign-in on the previous token when %s", async (_, then) => {
		const first = await signIn(userId);
		const second = must(await refresh(first));
		await then(second);
		expect((await refresh(first)).ok).toBe(false);
		expect(await alive(first)).toBe(false);
		expect(await useAccessToken(second.accessToken)).toBeNull();
	});

	it("ends the sign-in on a token spent two rotations ago, however soon", async () => {
		const first = await signIn(userId);
		const second = must(await refresh(first));
		must(await refresh(second));
		expect((await refresh(first)).ok).toBe(false);
		expect(await alive(first)).toBe(false);
	});

	it("ends the sign-in when a pair replaced by a repeat is presented", async () => {
		const first = await signIn(userId);
		const replaced = must(await refresh(first));
		must(await refresh(first));
		expect((await refresh(replaced)).ok).toBe(false);
		expect(await alive(first)).toBe(false);
	});

	it("leaves one usable pair after concurrent refreshes with one token", async () => {
		for (const count of [2, 5]) {
			const first = await signIn(userId);
			const results = await Promise.all(Array.from({ length: count }, () => refresh(first)));
			const pairs = results.map(must);
			const stored = await row(first.signInId);
			const usable = pairs.filter((p) => hashSecret(p.accessToken) === stored?.accessHash);
			expect(usable).toHaveLength(1);
			expect(hashSecret(usable[0].refreshToken)).toBe(stored?.refreshHash);
			expect(stored?.revokedAt).toBeUndefined();
		}
	});

	it("keeps the pair in step under a repeat racing the first use", async () => {
		for (let i = 0; i < 10; i++) {
			const first = await signIn(userId);
			const second = must(await refresh(first));
			const [used, repeat] = await Promise.all([
				useAccessToken(second.accessToken),
				refresh(first),
			]);
			// Never both: a pair accepted here and replaced too would be two live holders.
			expect(used !== null && repeat.ok).toBe(false);
		}
	});

	it("refuses another client_id without ending anything", async () => {
		const first = await signIn(userId);
		expect((await refresh(first, "Other app")).ok).toBe(false);
		expect(await alive(first)).toBe(true);
		expect((await refresh(first)).ok).toBe(true);
	});

	it("refuses what is not a refresh token", async () => {
		const first = await signIn(userId);
		for (const refreshToken of ["", "cerea_rt_short", first.accessToken]) {
			expect((await rotateRefresh({ refreshToken, clientId: APP, allowUser: allow })).ok).toBe(
				false
			);
		}
		expect(await alive(first)).toBe(true);
	});
});

describe("time", () => {
	const DAY = 86_400_000;

	it("ends the access token after 15 minutes", async () => {
		const tokens = await signIn(userId);
		later(15 * 60_000 + 1000);
		expect(await useAccessToken(tokens.accessToken)).toBeNull();
		expect((await refresh(tokens)).ok).toBe(true);
	});

	it("ends a sign-in unused for 30 days", async () => {
		const tokens = await signIn(userId);
		later(30 * DAY + 1000);
		expect((await refresh(tokens)).ok).toBe(false);
		expect(await listAppSignIns(userId)).toEqual([]);
	});

	it("ends a bounded sign-in with its bound", async () => {
		const tokens = await signIn(userId, { boundUntil: new Date(Date.now() + 60_000) });
		expect(tokens.expiresIn).toBeLessThanOrEqual(60);
		later(61_000);
		expect(await useAccessToken(tokens.accessToken)).toBeNull();
		expect((await refresh(tokens)).ok).toBe(false);
		expect(await listAppSignIns(userId)).toEqual([]);
	});

	it("writes lastUsedAt at most once a minute", async () => {
		const tokens = await signIn(userId);
		const before = await row(tokens.signInId);
		if (!before) throw new Error("no row");
		await touchAppSignIn(before, new Date(before.lastUsedAt.getTime() + 59_000));
		expect((await row(tokens.signInId))?.lastUsedAt).toEqual(before.lastUsedAt);
		const next = new Date(before.lastUsedAt.getTime() + 61_000);
		await touchAppSignIn(before, next);
		expect((await row(tokens.signInId))?.lastUsedAt).toEqual(next);
		expect((await row(tokens.signInId))?.deleteAt).toEqual(new Date(next.getTime() + 30 * DAY));
	});
});

describe("ending", () => {
	it("keeps 50 per user, ending the longest unused", async () => {
		const first = await signIn(userId);
		await collections.appSignIns.updateOne(
			{ _id: new ObjectId(first.signInId) },
			{ $set: { lastUsedAt: new Date(Date.now() - 3600_000) } }
		);
		for (let i = 0; i < 50; i++) await signIn(userId);
		expect(await listAppSignIns(userId)).toHaveLength(50);
		expect(await alive(first)).toBe(false);
	});

	it.each(["accessToken", "refreshToken"] as const)(
		"revokes by the %s although a refresh lands in between",
		async (kind) => {
			const tokens = await signIn(userId);
			const find = collections.appSignIns.findOne.bind(collections.appSignIns);
			const spy = vi.spyOn(collections.appSignIns, "findOne").mockImplementationOnce((async (
				filter: Parameters<typeof find>[0]
			) => {
				const read = await find(filter ?? {});
				must(await refresh(tokens));
				return read;
			}) as never);
			await revokeByToken(tokens[kind]);
			spy.mockRestore();
			expect(await alive(tokens)).toBe(false);
		}
	);

	it("revokes by either token, and ignores anything else", async () => {
		for (const kind of ["accessToken", "refreshToken"] as const) {
			const tokens = await signIn(userId);
			await revokeByToken("cerea_at_unknown");
			await revokeByToken("junk");
			expect(await alive(tokens)).toBe(true);
			await revokeByToken(tokens[kind]);
			expect(await alive(tokens)).toBe(false);
		}
	});

	/** The next read of a sign-in answers it, then `renew` lands before the caller acts on it. */
	function renewAfterNextRead(renew: () => Promise<unknown>) {
		const find = collections.appSignIns.findOne.bind(collections.appSignIns);
		vi.spyOn(collections.appSignIns, "findOne").mockImplementationOnce((async (
			filter: Parameters<typeof find>[0]
		) => {
			const found = await find(filter);
			await renew();
			return found;
		}) as never);
	}

	it.each(["accessToken", "refreshToken"] as const)(
		"lets a renewal that lands during a revocation by %s live",
		async (kind) => {
			const old = await signIn(userId);
			let renewed: TokenPair | undefined;
			renewAfterNextRead(async () => {
				renewed = await signIn(userId, { renewId: new ObjectId(old.signInId) });
			});
			await revokeByToken(old[kind]);
			vi.restoreAllMocks();
			expect(renewed?.signInId).toBe(old.signInId);
			expect(await useAccessToken(renewed?.accessToken ?? "")).not.toBeNull();
		}
	);

	it("lets a renewal that lands while a spent refresh token is judged live", async () => {
		const old = await signIn(userId);
		must(await refresh(must(await refresh(old))));
		let renewed: TokenPair | undefined;
		renewAfterNextRead(async () => {
			renewed = await signIn(userId, { renewId: new ObjectId(old.signInId) });
		});
		expect((await refresh(old)).ok).toBe(false);
		vi.restoreAllMocks();
		expect(await useAccessToken(renewed?.accessToken ?? "")).not.toBeNull();
	});

	it("does not end a renewal when the code before it is presented again", async () => {
		const first = await makeCode(userId);
		const old = must(await exchange(first));
		const renewed = await signIn(userId, { renewId: new ObjectId(old.signInId) });
		expect((await exchange(first)).ok).toBe(false);
		expect(await useAccessToken(renewed.accessToken)).not.toBeNull();
	});

	it("lists the newest sign-in first, whichever was used last", async () => {
		const older = await signIn(userId);
		const newer = await signIn(userId);
		await collections.appSignIns.updateOne(
			{ _id: new ObjectId(older.signInId) },
			{ $set: { createdAt: new Date(Date.now() - 86_400_000), lastUsedAt: new Date() } }
		);
		expect((await listAppSignIns(userId)).map((r) => r._id.toString())).toEqual([
			newer.signInId,
			older.signInId,
		]);
	});

	it("removes only the user's own", async () => {
		const tokens = await signIn(userId);
		const other = (await createTestUser()).user._id;
		expect(await endOwnAppSignIn(other, tokens.signInId)).toBe(false);
		expect(await endOwnAppSignIn(userId, "nope")).toBe(false);
		expect(await alive(tokens)).toBe(true);
		expect(await endOwnAppSignIn(userId, tokens.signInId)).toBe(true);
		expect(await alive(tokens)).toBe(false);
	});

	it("rings the sign-in's own doorbell, and calls the listener once", async () => {
		setBusForTests(new Bus(null));
		const tokens = await signIn(userId);
		const other = await signIn(userId);
		const ended = vi.fn();
		const untouched = vi.fn();
		const off = onAppSignInEnded(tokens.signInId, ended, 60_000);
		const offOther = onAppSignInEnded(other.signInId, untouched, 60_000);
		await revokeByToken(tokens.accessToken);
		await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
		await revokeByToken(tokens.accessToken);
		expect(untouched).not.toHaveBeenCalled();
		expect(ended).toHaveBeenCalledTimes(1);
		off();
		offOther();
	});

	it("tells a listener by its poll when a doorbell was lost, or the sign-in had ended", async () => {
		const tokens = await signIn(userId);
		const ended = vi.fn();
		const off = onAppSignInEnded(tokens.signInId, ended, 20);
		await collections.appSignIns.updateOne(
			{ _id: new ObjectId(tokens.signInId) },
			{ $set: { revokedAt: new Date() } }
		);
		await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
		const late = vi.fn();
		const offLate = onAppSignInEnded(tokens.signInId, late, 60_000);
		await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1));
		off();
		offLate();
	});

	it("logs no token, code or verifier", async () => {
		const lines: unknown[] = [];
		const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
			vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
				lines.push(args);
			}) as never)
		);
		const made = await makeCode(userId);
		const tokens = must(await exchange(made));
		const next = must(await refresh(tokens));
		await refresh(tokens);
		await exchange(made);
		await revokeByToken(next.accessToken);
		const logged = JSON.stringify(lines);
		expect(logged).toContain("app_sign_in_ended");
		for (const secret of [made.code, made.verifier, tokens.accessToken, next.refreshToken]) {
			expect(logged).not.toContain(secret);
		}
		for (const spy of spies) spy.mockRestore();
	});
});
