import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ value: "" }));
vi.mock("#lib/server/appConfig.ts", () => ({
	appConfig: {
		get CHAT_COMPACTION_PERCENT() {
			return state.value;
		},
	},
}));

const { compactionPercent } = await import("./compactionPercent");

describe("compactionPercent", () => {
	it("is a whole number from 30 to 90, 80 when unset or unreadable", () => {
		for (const [value, expected] of [
			["", 80],
			["banana", 80],
			["55", 55],
			["55.6", 56],
			["5", 30],
			["100", 90],
		] as const) {
			state.value = value;
			expect(compactionPercent(), value).toBe(expected);
		}
	});
});
