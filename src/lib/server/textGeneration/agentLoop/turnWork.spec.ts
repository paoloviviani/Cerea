/** What a turn's model calls count towards its token limit: the chat sent again does not count in full. */
import { describe, expect, it } from "vitest";
import type { CallReport } from "#lib/server/turnStats.ts";
import { MAX_TOOL_ROUNDS, MAX_TURN_TOKENS, turnWork } from "./budgets";

/** A chat of `size` tokens, each round adding `grows` (some of it output). */
function rounds(count: number, size: number, grows: number, cached = false): CallReport[] {
	return Array.from({ length: count }, (_, i) => ({
		inputTokens: size + i * grows,
		outputTokens: 500,
		...(cached && i > 0 ? { cachedInputTokens: size + (i - 1) * grows } : {}),
	}));
}
/** How many rounds run before the limit is reached. */
function roundsUntilLimit(size: number, grows: number, cached = false): number {
	let count = 0;
	while (count < 1000 && turnWork(rounds(count, size, grows, cached)) < MAX_TURN_TOKENS) count++;
	return count;
}

describe("turnWork", () => {
	it("counts the first call in full, and a chat sent again for a quarter", () => {
		expect(turnWork([{ inputTokens: 1000, outputTokens: 100 }])).toBe(1100);
		// The second call sends the 1,100 again and 200 new ones.
		expect(
			turnWork([
				{ inputTokens: 1000, outputTokens: 100 },
				{ inputTokens: 1300, outputTokens: 50 },
			])
		).toBe(1100 + 275 + 200 + 50);
	});

	it("counts what the provider read from its cache for a tenth, on the first call too", () => {
		expect(turnWork([{ inputTokens: 1000, cachedInputTokens: 800, outputTokens: 0 }])).toBe(280);
		expect(
			turnWork([
				{ inputTokens: 1000, outputTokens: 0 },
				// 1,000 sent again: 600 of them cached. 500 are new.
				{ inputTokens: 1500, cachedInputTokens: 600, outputTokens: 0 },
			])
		).toBe(1000 + 60 + 100 + 500);
	});

	it("counts a request that got shorter as sent again, and never below nothing", () => {
		expect(
			turnWork([
				{ inputTokens: 1000, outputTokens: 0 },
				{ inputTokens: 400, outputTokens: 0 },
				{ inputTokens: 400, cachedInputTokens: 400, outputTokens: 0 },
			])
		).toBe(1000 + 100 + 40);
	});

	it("passes over a call that reported nothing", () => {
		expect(turnWork([])).toBe(0);
		expect(
			turnWork([{ inputTokens: 1000, outputTokens: 0 }, {}, { inputTokens: 1000, outputTokens: 0 }])
		).toBe(1250);
	});

	it("gives a chat of 400,000 tokens room to work, and still ends it", () => {
		// Counted in full, this chat had six rounds.
		expect(roundsUntilLimit(400_000, 3_000)).toBeGreaterThanOrEqual(18);
		expect(roundsUntilLimit(400_000, 3_000, true)).toBeGreaterThanOrEqual(40);
		expect(roundsUntilLimit(400_000, 3_000, true)).toBeLessThan(MAX_TOOL_ROUNDS);
	});

	it("bounds what is sent: four times the budget without a cache, ten times with one", () => {
		for (const [cached, times] of [
			[false, 4],
			[true, 10],
		] as const) {
			for (const size of [50_000, 400_000, 1_000_000]) {
				// The round that crosses the limit still finishes.
				const before = rounds(roundsUntilLimit(size, 3_000, cached) - 1, size, 3_000, cached);
				const sent = before.reduce((sum, c) => sum + (c.inputTokens ?? 0), 0);
				expect(sent).toBeLessThanOrEqual(MAX_TURN_TOKENS * times);
			}
		}
	});
});
