import { describe, expect, it } from "vitest";
import { windowShowing } from "../src/main/windowShowing.ts";

const w = (o: Partial<{ d: boolean; v: boolean; m: boolean }>) => ({
	isDestroyed: () => o.d ?? false,
	isVisible: () => o.v ?? true,
	isMinimized: () => o.m ?? false,
});

describe("windowShowing", () => {
	it("is true for a shown window", () => expect(windowShowing(w({}))).toBe(true));
	it("is false when hidden", () => expect(windowShowing(w({ v: false }))).toBe(false));
	it("is false when minimised", () => expect(windowShowing(w({ m: true }))).toBe(false));
	it("is false when destroyed", () => expect(windowShowing(w({ d: true }))).toBe(false));
	it("is false with no window", () => expect(windowShowing(undefined)).toBe(false));
});
