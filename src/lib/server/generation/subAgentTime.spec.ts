import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubAgentTime, SUBAGENT_HOLD_GRACE_MS } from "./subAgentTime";
import { armTurnCap, TurnTimeoutError } from "./turnCap";

vi.mock("#lib/server/appConfig.ts", () => ({ appConfig: {} }));

const MIN = 60_000;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const capped = (minutes = 30) => {
	const ctrl = new AbortController();
	const time = createSubAgentTime();
	const disarm = armTurnCap(ctrl, minutes, time);
	return { ctrl, time, disarm };
};

describe("the turn cap and sub-agents' time", () => {
	it("is a plain cap for a turn without sub-agents", () => {
		const { ctrl } = capped();
		vi.advanceTimersByTime(30 * MIN - 1);
		expect(ctrl.signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(ctrl.signal.reason).toBeInstanceOf(TurnTimeoutError);
	});

	it("stands still while one works and goes on with what was left", () => {
		const { ctrl, time } = capped();
		vi.advanceTimersByTime(10 * MIN);
		const done = time.working(35 * MIN);
		vi.advanceTimersByTime(25 * MIN);
		expect(ctrl.signal.aborted).toBe(false);
		done();
		vi.advanceTimersByTime(20 * MIN - 1);
		expect(ctrl.signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(ctrl.signal.aborted).toBe(true);
	});

	it("counts overlapping sub-agents once", () => {
		const { ctrl, time } = capped();
		const a = time.working(35 * MIN);
		vi.advanceTimersByTime(5 * MIN);
		const b = time.working(35 * MIN);
		vi.advanceTimersByTime(10 * MIN);
		a();
		a(); // released twice counts once
		vi.advanceTimersByTime(10 * MIN);
		expect(time.busy).toBe(true);
		b();
		expect(time.excludedMs()).toBe(25 * MIN);
		vi.advanceTimersByTime(30 * MIN - 1);
		expect(ctrl.signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(ctrl.signal.aborted).toBe(true);
	});

	it("runs again if a sub-agent never returns", () => {
		const { ctrl, time } = capped();
		time.working(30 * MIN + SUBAGENT_HOLD_GRACE_MS);
		vi.advanceTimersByTime(35 * MIN);
		expect(time.busy).toBe(false);
		expect(time.excludedMs()).toBe(35 * MIN);
		vi.advanceTimersByTime(30 * MIN);
		expect(ctrl.signal.aborted).toBe(true);
	});

	it("can be disarmed while one works, and a Stop is left as it was", () => {
		const { ctrl, time, disarm } = capped(1);
		const done = time.working(35 * MIN);
		disarm();
		done();
		vi.advanceTimersByTime(10 * MIN);
		expect(ctrl.signal.aborted).toBe(false);
	});
});
