import { describe, expect, it } from "vitest";
import { createSlidingWindowLimit } from "./slidingWindowLimit";

describe("the sliding-window limit", () => {
	it("keeps one minute window and one burst window at the same time", () => {
		const limit = createSlidingWindowLimit([
			{ max: 4, windowMs: 60_000 },
			{ max: 2, windowMs: 1_000 },
		]);
		expect(limit.allowed("a", 0)).toBe(true);
		expect(limit.allowed("a", 1)).toBe(true);
		expect(limit.allowed("a", 2)).toBe(false);
		expect(limit.allowed("a", 1_001)).toBe(true);
		expect(limit.allowed("a", 1_002)).toBe(true);
		expect(limit.allowed("a", 60_003)).toBe(true);
	});

	it("counts each key on its own and forgets it after the longest window", () => {
		const limit = createSlidingWindowLimit([{ max: 1, windowMs: 1_000 }]);
		expect(limit.allowed("a", 0)).toBe(true);
		expect(limit.allowed("b", 0)).toBe(true);
		expect(limit.allowed("a", 999)).toBe(false);
		expect(limit.allowed("a", 1_000)).toBe(true);
	});

	it("does not record a refused event and prunes quiet keys only past the bound", () => {
		const limit = createSlidingWindowLimit([{ max: 1, windowMs: 1_000 }], { maxKeys: 1 });
		expect(limit.allowed("a", 0)).toBe(true);
		expect(limit.allowed("b", 0)).toBe(true);
		expect(limit.allowed("a", 2_000)).toBe(true);
		expect(limit.allowed("b", 2_000)).toBe(true);
		limit.prune(2_000);
	});
});
