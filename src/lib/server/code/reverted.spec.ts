/** A revert rung or heard while a process's connection to Valkey is away or coming back. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { Bus, setBusForTests } from "#lib/server/bus/index.ts";
import { FakeHub, FakeTransport } from "#lib/server/bus/fakeTransport.ts";
import { onReverted, ringReverted } from "./reverted.ts";

const settle = () => vi.advanceTimersByTimeAsync(0);

function processes() {
	const hub = new FakeHub();
	const ta = new FakeTransport(hub);
	const tb = new FakeTransport(hub);
	const a = new Bus(ta);
	const b = new Bus(tb);
	ta.setUp(true);
	tb.setUp(true);
	return { a, b, ta, tb, hub };
}

async function listen(bus: Bus, session: string) {
	setBusForTests(bus);
	const heard = vi.fn();
	const off = onReverted("d", session, heard);
	await settle();
	return { heard, off };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.useRealTimers();
	setBusForTests(undefined);
});

describe("a revert while the bus is away", () => {
	it("is stored and rung when the ringer's bus is back", async () => {
		const { a, b, ta, hub } = processes();
		const other = await listen(b, "away");
		ta.setUp(false);
		setBusForTests(a);
		ringReverted("d", "away");
		await settle();
		expect(other.heard).not.toHaveBeenCalled();
		ta.setUp(true);
		await settle();
		expect(hub.hashes.has("cerea:reverted:agent-reverted:d:away")).toBe(true);
		expect(other.heard).toHaveBeenCalled();
		other.off();
	});

	it("is tried again while the keys are not back yet", async () => {
		const { a, b, ta, hub } = processes();
		const other = await listen(b, "late");
		ta.setUp(false);
		setBusForTests(a);
		ringReverted("d", "late");
		ta.failing = true;
		ta.setUp(true);
		await vi.advanceTimersByTimeAsync(1_000);
		ta.failing = false;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(hub.hashes.has("cerea:reverted:agent-reverted:d:late")).toBe(true);
		expect(other.heard).toHaveBeenCalled();
		other.off();
	});
});

describe("a revert while only the keys fail", () => {
	it("is stored and rung again, with no reconnect", async () => {
		const { a, b, ta, hub } = processes();
		const other = await listen(b, "keys");
		setBusForTests(a);
		vi.spyOn(ta, "hashSet").mockRejectedValueOnce(new Error("keys away"));
		ringReverted("d", "keys");
		await settle();
		expect(hub.hashes.has("cerea:reverted:agent-reverted:d:keys")).toBe(true);
		expect(ta.published).toHaveLength(2);
		other.off();
	});
});

describe("a mark that could not be stored for a long while", () => {
	it("is stored and rung after the next mark that is", async () => {
		const { a, ta, hub } = processes();
		setBusForTests(a);
		ta.failing = true;
		ringReverted("d", "first");
		await vi.advanceTimersByTimeAsync(10_000);
		ta.failing = false;
		ringReverted("d", "second");
		await vi.advanceTimersByTimeAsync(0);
		expect(hub.hashes.has("cerea:reverted:agent-reverted:d:first")).toBe(true);
		expect(ta.published).toContainEqual([expect.stringContaining("d:first"), expect.anything()]);
	});
});

describe("a listener whose bus is back before the keys are", () => {
	it("reads the mark again rather than taking the session as reverted", async () => {
		const { b, tb } = processes();
		const other = await listen(b, "quiet");
		tb.setUp(false);
		tb.failing = true;
		tb.setUp(true);
		await vi.advanceTimersByTimeAsync(1_000);
		tb.failing = false;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(other.heard).not.toHaveBeenCalled();
		other.off();
	});

	it("takes it as reverted when they stay away", async () => {
		const { b, tb } = processes();
		const other = await listen(b, "gone");
		tb.setUp(false);
		tb.failing = true;
		tb.setUp(true);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(other.heard).toHaveBeenCalledTimes(1);
		other.off();
	});
});
