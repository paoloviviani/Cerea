import { describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { Bus, POLL_MS, doorbellWaiter, pollInterval } from "./index.ts";
import { FakeHub, FakeTransport } from "./fakeTransport.ts";
import { backoffMs } from "./valkeyTransport.ts";

function pair() {
	const hub = new FakeHub();
	const ta = new FakeTransport(hub);
	const tb = new FakeTransport(hub);
	const a = new Bus(ta);
	const b = new Bus(tb);
	ta.setUp(true);
	tb.setUp(true);
	return { a, b, ta, tb, hub };
}

describe("Bus without Valkey (in-process)", () => {
	it("rings this process's subscribers, reports unconfigured and never up", () => {
		const bus = new Bus(null);
		const bell = vi.fn();
		const off = bus.subscribe("x", bell);
		bus.publish("x");
		bus.publish("other");
		expect(bell).toHaveBeenCalledTimes(1);
		off();
		bus.publish("x");
		expect(bell).toHaveBeenCalledTimes(1);
		expect(bus.status()).toBe("unconfigured");
		expect(bus.isUp()).toBe(false);
		expect(pollInterval("abort", bus)).toBe(POLL_MS.abort.down);
	});

	it("keeps ringing the others when a listener throws", () => {
		const bus = new Bus(null);
		const good = vi.fn();
		bus.subscribe("x", () => {
			throw new Error("boom");
		});
		bus.subscribe("x", good);
		expect(() => bus.publish("x")).not.toThrow();
		expect(good).toHaveBeenCalled();
	});
});

describe("Bus over a transport", () => {
	it("rings the other process once and this one once", () => {
		const { a, b } = pair();
		const onA = vi.fn();
		const onB = vi.fn();
		a.subscribe("abort", onA);
		b.subscribe("abort", onB);
		a.publish("abort");
		expect(onA).toHaveBeenCalledTimes(1); // local only: its own message is not delivered twice
		expect(onB).toHaveBeenCalledTimes(1);
	});

	it("carries no payload of record: the message is the sender's id only", async () => {
		const { a, ta } = pair();
		a.publish("turn:c:m");
		expect(ta.published).toHaveLength(1);
		expect(ta.published[0][0]).toBe("cerea:bus:turn:c:m");
		expect(ta.published[0][1]).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("is up with the transport, and polls slowly only then", () => {
		const { a, ta } = pair();
		expect(a.status()).toBe("up");
		expect(pollInterval("turnTail", a)).toBe(POLL_MS.turnTail.up);
		ta.setUp(false);
		expect(a.status()).toBe("down");
		expect(pollInterval("turnTail", a)).toBe(POLL_MS.turnTail.down);
	});

	it("drops a publish while down, and never throws when the transport fails", () => {
		const { a, ta } = pair();
		ta.failing = true;
		expect(() => a.publish("x")).not.toThrow();
		ta.setUp(false);
		a.publish("x");
		expect(ta.published).toHaveLength(0);
	});

	it("a failing transport.subscribe is swallowed, and retried when the connection comes back", async () => {
		const hub = new FakeHub();
		const t = new FakeTransport(hub);
		const bus = new Bus(t);
		t.setUp(true);
		t.failing = true;
		const bell = vi.fn();
		expect(() => bus.subscribe("x", bell)).not.toThrow();
		await Promise.resolve();
		expect(t.channels.has("cerea:bus:x")).toBe(false);
		t.failing = false;
		t.setUp(false);
		t.setUp(true);
		await Promise.resolve();
		expect(t.channels.has("cerea:bus:x")).toBe(true);
	});

	it("resubscribes every channel after a reconnect and tells the listeners to look again", async () => {
		const { a, b, ta } = pair();
		const onA = vi.fn();
		a.subscribe("live", onA);
		await Promise.resolve();
		ta.setUp(false); // down: listeners re-time (they switch to the short poll)
		expect(onA).toHaveBeenCalledTimes(1);
		b.publish("live"); // lost: a is not subscribed while down
		expect(onA).toHaveBeenCalledTimes(1);
		ta.setUp(true); // up: one look to catch up, and the subscription is back
		await vi.waitFor(() => expect(onA).toHaveBeenCalledTimes(2));
		expect(ta.channels.has("cerea:bus:live")).toBe(true); // "up" came after the subscribe
		b.publish("live");
		expect(onA).toHaveBeenCalledTimes(3);
	});

	it("unsubscribes on the wire when the last listener goes", async () => {
		const { a, ta } = pair();
		const off1 = a.subscribe("x", () => undefined);
		const off2 = a.subscribe("x", () => undefined);
		await Promise.resolve();
		off1();
		expect(ta.channels.has("cerea:bus:x")).toBe(true);
		off2();
		expect(ta.channels.has("cerea:bus:x")).toBe(false);
	});

	it("ignores messages that are not its own prefix", () => {
		const { a, ta } = pair();
		const bell = vi.fn();
		a.subscribe("x", bell);
		ta.handler?.("somebody:else", "id");
		expect(bell).not.toHaveBeenCalled();
	});
});

describe("doorbellWaiter", () => {
	function stream() {
		let closed = false;
		const closers: Array<() => void> = [];
		return {
			get closed() {
				return closed;
			},
			timeout: (ms: number, fn: () => void) => {
				const t = setTimeout(fn, ms);
				return () => clearTimeout(t);
			},
			onClose: (fn: () => void) => closers.push(fn),
			close: () => {
				closed = true;
				for (const fn of closers) fn();
			},
		};
	}

	it("resolves on a doorbell before the interval, and at the interval without one", async () => {
		vi.useFakeTimers();
		try {
			const bus = new Bus(null);
			const s = stream();
			const w = doorbellWaiter("x", s, bus);
			let woke = 0;
			void w.wait(10_000).then(() => woke++);
			await vi.advanceTimersByTimeAsync(100);
			expect(woke).toBe(0);
			bus.publish("x");
			await vi.advanceTimersByTimeAsync(0);
			expect(woke).toBe(1);
			void w.wait(10_000).then(() => woke++);
			await vi.advanceTimersByTimeAsync(9_999);
			expect(woke).toBe(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(woke).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a doorbell that rang while the reader was busy is not lost", async () => {
		const bus = new Bus(null);
		const w = doorbellWaiter("x", stream(), bus);
		bus.publish("x");
		await expect(w.wait(60_000)).resolves.toBeUndefined();
	});

	it("resolves and unsubscribes when the stream closes", async () => {
		const bus = new Bus(null);
		const s = stream();
		const w = doorbellWaiter("x", s, bus);
		const pending = w.wait(60_000);
		s.close();
		await expect(pending).resolves.toBeUndefined();
		const bell = vi.fn();
		bus.subscribe("x", bell);
		bus.publish("x");
		expect(bell).toHaveBeenCalledTimes(1);
	});
});

describe("backoffMs", () => {
	it("grows from about 100 ms and is capped near 5 s", () => {
		expect(backoffMs(1)).toBeGreaterThanOrEqual(75);
		expect(backoffMs(1)).toBeLessThanOrEqual(125);
		expect(backoffMs(3)).toBeGreaterThan(backoffMs(1) * 0.9);
		for (let n = 1; n < 30; n++) expect(backoffMs(n)).toBeLessThanOrEqual(6_250);
	});
});
