/** The tool phase's time limit (ADR 0164's turn policy) does not count sub-agents' time. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubAgentTime } from "#lib/server/generation/subAgentTime.ts";
import { MAX_TURN_MS } from "./budgets";

vi.mock("#lib/server/logger.ts", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { buildTurnPolicy } = await import("./turnPolicy");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the turn's tool phase", () => {
	it("leaves the time a sub-agent worked out of its limit", () => {
		const subAgentTime = createSubAgentTime();
		// Only the limits are exercised: what they read is all that is given.
		const policy = buildTurnPolicy({
			subAgentTime,
			turnStats: { mainReports: [] },
			completionBase: {},
			builtinTools: [],
			conversationId: { toString: () => "c" },
		} as unknown as Parameters<typeof buildTurnPolicy>[0]);
		const reached = () =>
			policy.budgets.limits.some((limit) => limit.reached({ round: 1 } as never, []));
		policy.started?.();
		const done = subAgentTime.working(MAX_TURN_MS * 3);
		vi.advanceTimersByTime(MAX_TURN_MS * 2);
		expect(reached()).toBe(false);
		done();
		vi.advanceTimersByTime(MAX_TURN_MS - 1);
		expect(reached()).toBe(false);
		vi.advanceTimersByTime(1);
		expect(reached()).toBe(true);
	});
});
