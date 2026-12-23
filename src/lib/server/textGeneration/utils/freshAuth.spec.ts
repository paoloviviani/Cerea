import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const accessTokenFor = vi.fn();
vi.mock("#lib/server/schedules/grants.ts", () => ({
	accessTokenFor,
	SESSION_LOCK_WAIT_MS: 3_000,
}));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const signIn = vi.fn();
vi.mock("#lib/server/database.ts", () => ({ collections: { appSignIns: { findOne: signIn } } }));

const {
	createRefreshAuth,
	freshTokenFrom,
	tokenNow,
	AUTH_LEEWAY_MS,
	AUTH_RETRY_MS,
	AUTH_BUSY_RETRY_MS,
} = await import("./freshAuth");

const MIN = 60_000;
const userId = new ObjectId();
const turn = { Authorization: "Bearer turn-token", "ChatUI-Conversation-ID": "c" };
const grant = (value: string, inMs: number) => ({
	value,
	expiresAt: new Date(Date.now() + inMs),
});

beforeEach(() => {
	vi.useFakeTimers();
	accessTokenFor.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("the token of a long run", () => {
	it("asks the grant again only once the token is close to expiry", async () => {
		accessTokenFor.mockResolvedValueOnce(grant("one", 20 * MIN));
		const refresh = createRefreshAuth(userId);
		expect((await refresh(turn)).Authorization).toBe("Bearer one");
		vi.advanceTimersByTime(14 * MIN);
		expect((await refresh(turn)).Authorization).toBe("Bearer one");
		expect(accessTokenFor).toHaveBeenCalledTimes(1);
		accessTokenFor.mockResolvedValueOnce(grant("two", 60 * MIN));
		vi.advanceTimersByTime(2 * MIN);
		expect(await refresh(turn)).toEqual({ ...turn, Authorization: "Bearer two" });
		expect(accessTokenFor).toHaveBeenLastCalledWith(userId, {
			leewayMs: AUTH_LEEWAY_MS,
			lockWaitMs: 3_000,
		});
	});

	it("carries on with the token there is when it cannot", async () => {
		accessTokenFor.mockRejectedValue(new Error("no grant"));
		const refresh = createRefreshAuth(userId, { forSchedule: true });
		expect(await refresh(turn)).toEqual(turn);
		expect(accessTokenFor).toHaveBeenLastCalledWith(
			userId,
			expect.objectContaining({ forSchedule: true })
		);
	});

	it("is refreshed once for calls made together", async () => {
		accessTokenFor.mockResolvedValue(grant("one", 20 * MIN));
		const refresh = createRefreshAuth(userId);
		const all = await Promise.all([refresh(turn), refresh(turn), refresh(turn)]);
		expect(all.map((h) => h.Authorization)).toEqual(Array(3).fill("Bearer one"));
		expect(accessTokenFor).toHaveBeenCalledTimes(1);
	});

	it("is not asked for again for a minute after a failure", async () => {
		accessTokenFor.mockResolvedValueOnce(grant("one", 4 * MIN));
		const refresh = createRefreshAuth(userId);
		await refresh(turn);
		accessTokenFor.mockRejectedValue(new Error("down"));
		expect((await refresh(turn)).Authorization).toBe("Bearer one");
		vi.advanceTimersByTime(AUTH_RETRY_MS - 1);
		expect((await refresh(turn)).Authorization).toBe("Bearer one");
		expect(accessTokenFor).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(1);
		await refresh(turn);
		expect(accessTokenFor).toHaveBeenCalledTimes(3);
		// Expired while waiting: the turn's own token stands again.
		vi.advanceTimersByTime(4 * MIN);
		accessTokenFor.mockRejectedValue(new Error("down"));
		expect(await refresh(turn)).toEqual(turn);
	});

	it("is asked for again in a moment when another refresh was under way", async () => {
		accessTokenFor.mockRejectedValueOnce(
			Object.assign(new Error("busy"), { name: "GrantBusyError" })
		);
		accessTokenFor.mockResolvedValueOnce(grant("one", 60 * MIN));
		const refresh = createRefreshAuth(userId);
		expect(await refresh(turn)).toEqual(turn);
		expect(await refresh(turn)).toEqual(turn);
		vi.advanceTimersByTime(AUTH_BUSY_RETRY_MS);
		expect((await refresh(turn)).Authorization).toBe("Bearer one");
		expect(accessTokenFor).toHaveBeenCalledTimes(2);
	});

	it("leaves headers without a token alone", async () => {
		const refresh = createRefreshAuth(userId);
		const bare = { "ChatUI-Conversation-ID": "c" };
		expect(await refresh(bare as Record<string, string>)).toBe(bare);
		expect(accessTokenFor).not.toHaveBeenCalled();
	});
});

describe("the token of an app's long run", () => {
	const appSession = `app:${new ObjectId().toString()}`;

	it("is asked of the grant the app was allowed over", async () => {
		signIn.mockResolvedValue({ grantGeneration: "first" });
		accessTokenFor.mockResolvedValue(grant("one", 20 * MIN));

		const refresh = createRefreshAuth(userId, { appSession });

		expect((await refresh(turn)).Authorization).toBe("Bearer one");
		expect(accessTokenFor).toHaveBeenCalledWith(
			userId,
			expect.objectContaining({ generation: { id: "first" } })
		);
		expect(signIn).toHaveBeenCalledWith(expect.objectContaining({ revokedAt: { $exists: false } }));
	});

	it("is not renewed once the app is removed: the turn's own stands", async () => {
		signIn.mockResolvedValue(null);
		accessTokenFor.mockResolvedValue(grant("new", 20 * MIN));

		const refresh = createRefreshAuth(userId, { appSession });

		expect(await refresh(turn)).toEqual(turn);
		expect(accessTokenFor).not.toHaveBeenCalled();
	});
});

describe("the token of a tool in a long run", () => {
	it("is the current one, and the held one when there is none to be had", async () => {
		accessTokenFor.mockResolvedValueOnce(grant("one", 20 * MIN));
		const fresh = freshTokenFrom(createRefreshAuth(userId));
		expect(await tokenNow("held", fresh)).toBe("one");
		accessTokenFor.mockRejectedValue(new Error("no grant"));
		expect(await tokenNow("held", freshTokenFrom(createRefreshAuth(userId)))).toBe("held");
		expect(await tokenNow("held", undefined)).toBe("held");
		expect(await tokenNow(undefined, fresh)).toBeUndefined();
	});
});
