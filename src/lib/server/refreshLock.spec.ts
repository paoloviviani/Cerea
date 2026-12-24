/** What a refresh could not store is kept in memory, for a while. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addMinutes } from "date-fns";

const rows = vi.hoisted(() => new Set<string>());
vi.mock("#lib/migrations/lock.ts", () => ({
	LOCK_LIFE_MS: 3 * 60_000,
	acquireLock: async (key: string) => (rows.has(key) ? false : (rows.add(key), key)),
	releaseLock: async (key: string) => void rows.delete(key),
}));

import { RefreshLocks } from "./refreshLock";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.useRealTimers();
	rows.clear();
});

const locks = () =>
	new RefreshLocks<{ secret: string; until: Date }>({
		expiresAt: (value) => value.until,
		hide: (value) => ({ ...value, secret: `hidden:${value.secret}` }),
		show: (value) => ({ ...value, secret: value.secret.replace("hidden:", "") }),
	});

async function keep(held: ReturnType<typeof locks>, minutes: number) {
	const lock = await held.take("k");
	if (!lock) throw new Error("no lock");
	lock.unstored = { secret: "s", until: addMinutes(new Date(), minutes) };
	await lock.release();
}

describe("a kept answer", () => {
	it("is dropped once its access token has run out", async () => {
		const held = locks();
		await keep(held, 60);
		await vi.advanceTimersByTimeAsync(59 * 60_000);
		expect(held.kept("k")?.secret).toBe("s");
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(held.kept("k")).toBeUndefined();
	});

	it("is not dropped before the lock row runs out", async () => {
		const held = locks();
		await keep(held, 1);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(held.kept("k")?.secret).toBe("s");
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		expect(held.kept("k")).toBeUndefined();
	});

	it("can be forgotten, which releases its lock row", async () => {
		const held = locks();
		await keep(held, 60);
		expect(rows.size).toBe(1);
		await held.forget("k");
		expect(held.kept("k")).toBeUndefined();
		expect(rows.size).toBe(0);
	});
});
