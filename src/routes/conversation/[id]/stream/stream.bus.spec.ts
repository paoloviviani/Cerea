import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const turnLog = vi.hoisted(() => ({
	latestTurnGeneration: vi.fn(),
	turnEventsAfter: vi.fn(),
	isTurnAlive: vi.fn(),
}));

vi.mock("#lib/server/database.ts", () => ({
	collections: {
		conversations: { findOne: vi.fn(async () => ({ _id: "c" })) },
		generations: { findOne: vi.fn(async () => null) },
	},
}));
vi.mock("#lib/server/auth.ts", () => ({ authCondition: () => ({}) }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("#lib/server/generation/turnLog.ts", async () => ({
	...turnLog,
	createGapTracker: () => ({ blockedAt: () => false, advanced: () => undefined }),
}));

import { GET } from "./+server.ts";
import { Bus, setBusForTests } from "#lib/server/bus/index.ts";
import { turnChannel } from "#lib/server/bus/channels.ts";
import { FakeHub, FakeTransport } from "#lib/server/bus/fakeTransport.ts";

const conv = new ObjectId();
let ac = new AbortController();

async function open(): Promise<void> {
	const request = new Request(`http://x/conversation/${conv}/stream?messageId=m`, {
		signal: ac.signal,
	});
	const res = (await GET({
		params: { id: conv.toString() },
		locals: {},
		url: new URL(request.url),
		request,
	} as never)) as Response;
	void res.text(); // read in the background: the stream is driven by the timers
	await vi.advanceTimersByTimeAsync(0);
}

describe("turn tail: doorbell and safety poll", () => {
	afterEach(() => {
		ac.abort();
		ac = new AbortController();
		vi.useRealTimers();
		setBusForTests(undefined);
	});

	function setup() {
		vi.useFakeTimers();
		turnLog.latestTurnGeneration.mockResolvedValue({ messageId: "m" });
		turnLog.isTurnAlive.mockReset().mockResolvedValue({ alive: true, status: "running" });
		turnLog.turnEventsAfter.mockReset().mockResolvedValue([]);
	}

	it("without Valkey polls the log every 250 ms, as before", async () => {
		setup();
		setBusForTests(new Bus(null));
		await open();
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(249);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(250);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(3);
	});

	it("with Valkey drains on a doorbell from another process, and polls every 2 s otherwise", async () => {
		setup();
		const hub = new FakeHub();
		const mine = new FakeTransport(hub);
		const theirs = new FakeTransport(hub);
		setBusForTests(new Bus(mine));
		const writer = new Bus(theirs);
		mine.setUp(true);
		theirs.setUp(true);
		await open();
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(1); // no 250 ms polling

		// The writer on another replica appends an event, then rings.
		turnLog.turnEventsAfter.mockResolvedValueOnce([
			{ seq: 1, event: { type: "stream", token: "a" } },
		]);
		writer.publish(turnChannel(conv, "m"));
		await vi.advanceTimersByTimeAsync(0);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(2);
		expect(turnLog.turnEventsAfter.mock.calls[1][2]).toBe(0);

		// A lost doorbell: the safety poll still looks.
		await vi.advanceTimersByTimeAsync(1_999);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(3);
	});

	it("falls back to 250 ms polling when Valkey goes down mid-stream", async () => {
		setup();
		const t = new FakeTransport();
		setBusForTests(new Bus(t));
		t.setUp(true);
		await open();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(1);
		t.setUp(false); // wakes the wait: one look, then 250 ms
		await vi.advanceTimersByTimeAsync(0);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(250);
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(3);
	});
});
