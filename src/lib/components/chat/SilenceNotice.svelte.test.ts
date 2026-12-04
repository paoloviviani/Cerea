import SilenceNotice from "./SilenceNotice.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { describe, it, expect, afterEach, vi } from "vitest";
import { flushSync } from "svelte";

afterEach(() => vi.useRealTimers());

const noticeText = () =>
	document.querySelector('[data-testid="silence-notice"]')?.textContent?.trim() ?? "";

describe("SilenceNotice", () => {
	it("says nothing until the stream has been quiet for 20 s, then counts, and clears on new output", async () => {
		vi.useFakeTimers();
		const { rerender } = renderWithApp(SilenceNotice, { signature: 1, active: true });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(noticeText()).toBe("");

		await vi.advanceTimersByTimeAsync(15_000);
		flushSync();
		expect(noticeText()).toMatch(/no output for 15 s/);

		await vi.advanceTimersByTimeAsync(5 * 60_000);
		flushSync();
		expect(noticeText()).toMatch(/no output for 5 min/);

		await rerender({ signature: 2, active: true });
		flushSync();
		expect(noticeText()).toBe("");
	});

	it("shows nothing when the turn is not running", async () => {
		vi.useFakeTimers();
		renderWithApp(SilenceNotice, { signature: 1, active: false });
		await vi.advanceTimersByTimeAsync(120_000);
		flushSync();
		expect(noticeText()).toBe("");
	});
});
