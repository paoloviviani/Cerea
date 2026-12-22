import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const cursor = (rows: unknown[]) => ({ toArray: async () => rows });
const running = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("#lib/server/database.ts", () => ({
	collections: {
		generations: { find: vi.fn(() => cursor(running.rows)), findOne: vi.fn(async () => null) },
		turnStates: { find: vi.fn(() => cursor([])) },
		conversations: { find: vi.fn(() => cursor([])) },
	},
}));
vi.mock("#lib/server/auth.ts", () => ({ authCondition: () => ({}) }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET } from "./+server.ts";
import { collections } from "#lib/server/database.ts";
import { Bus, setBusForTests } from "#lib/server/bus/index.ts";
import { liveChannel } from "#lib/server/bus/channels.ts";
import { FakeHub, FakeTransport } from "#lib/server/bus/fakeTransport.ts";

let ac = new AbortController();

const ME = new ObjectId();
const THEM = new ObjectId();

async function open(): Promise<void> {
	const request = new Request("http://x/api/v2/generations/live", { signal: ac.signal });
	const res = (await GET({
		locals: { user: { _id: ME } },
		request,
		url: new URL(request.url),
	} as never)) as Response;
	void res.text();
	await vi.advanceTimersByTimeAsync(0);
}

const sweeps = () => vi.mocked(collections.generations.find).mock.calls.length;

describe("liveness feed: doorbell and safety poll", () => {
	afterEach(() => {
		ac.abort();
		ac = new AbortController();
		vi.useRealTimers();
		setBusForTests(undefined);
		vi.mocked(collections.generations.find).mockClear();
		running.rows = [];
	});

	it("without Valkey sweeps every 2 s, as before", async () => {
		vi.useFakeTimers();
		running.rows = [{ generationId: "g", conversationId: { toString: () => "c" } }];
		setBusForTests(new Bus(null));
		await open();
		expect(sweeps()).toBe(1);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(sweeps()).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sweeps()).toBe(2);
	});

	it("with Valkey sweeps on a doorbell, and every 10 s otherwise", async () => {
		vi.useFakeTimers();
		running.rows = [{ generationId: "g", conversationId: { toString: () => "c" } }];
		const hub = new FakeHub();
		const mine = new FakeTransport(hub);
		const theirs = new FakeTransport(hub);
		setBusForTests(new Bus(mine));
		const other = new Bus(theirs);
		mine.setUp(true);
		theirs.setUp(true);
		await open();
		expect(sweeps()).toBe(1);
		await vi.advanceTimersByTimeAsync(9_000);
		expect(sweeps()).toBe(1);
		other.publish(liveChannel({ userId: ME }));
		await vi.advanceTimersByTimeAsync(0);
		expect(sweeps()).toBe(2);
		await vi.advanceTimersByTimeAsync(9_999);
		expect(sweeps()).toBe(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(sweeps()).toBe(3);
	});

	async function valkeyFeed() {
		const hub = new FakeHub();
		const mine = new FakeTransport(hub);
		const theirs = new FakeTransport(hub);
		setBusForTests(new Bus(mine));
		const other = new Bus(theirs);
		mine.setUp(true);
		theirs.setUp(true);
		await open();
		return other;
	}

	it("other users' rings do not wake a feed", async () => {
		vi.useFakeTimers();
		running.rows = [{ generationId: "g", conversationId: { toString: () => "c" } }];
		const other = await valkeyFeed();
		expect(sweeps()).toBe(1);
		other.publish(liveChannel({ userId: THEM }));
		other.publish(liveChannel({ sessionId: "someone-else" }));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(sweeps()).toBe(1);
		// A change that cannot name its owner wakes everyone.
		other.publish(liveChannel({}));
		await vi.advanceTimersByTimeAsync(0);
		expect(sweeps()).toBe(2);
	});

	it("keeps at least 1 s between doorbell-driven sweeps", async () => {
		vi.useFakeTimers();
		running.rows = [{ generationId: "g", conversationId: { toString: () => "c" } }];
		const other = await valkeyFeed();
		await vi.advanceTimersByTimeAsync(2_000);
		other.publish(liveChannel({ userId: ME }));
		await vi.advanceTimersByTimeAsync(0);
		expect(sweeps()).toBe(2);
		// A burst right after: held until a second has passed since that sweep, then one sweep.
		for (let i = 0; i < 5; i++) other.publish(liveChannel({ userId: ME }));
		await vi.advanceTimersByTimeAsync(999);
		expect(sweeps()).toBe(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(sweeps()).toBe(3);
	});

	it("idle close: closes after 4 s with nothing running, however the sweeps are paced", async () => {
		vi.useFakeTimers();
		const other = await valkeyFeed(); // nothing running; poll is 10 s with Valkey up
		void other;
		const sent = () => sweeps();
		expect(sent()).toBe(1);
		await vi.advanceTimersByTimeAsync(3_999);
		expect(sweeps()).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		// The 4 s sweep found the feed idle long enough and closed it: no sweep follows.
		expect(sweeps()).toBe(2);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(sweeps()).toBe(2);
	});
});
