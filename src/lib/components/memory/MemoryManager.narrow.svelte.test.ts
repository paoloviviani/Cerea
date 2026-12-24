/**
 * A phone with a large system font (390px wide, text at 130%): the memory
 * card kept its Edit and Delete beside the text, so the text got one or two
 * words per line, and "Remembered for you" broke onto two lines.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { writable } from "svelte/store";

import MemoryManager from "./MemoryManager.svelte";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";

const TEXT = "Prefers concise answers with a short example, and never a long preamble.";

beforeEach(async () => {
	await page.viewport(390, 900);
	document.documentElement.style.fontSize = "130%";
	vi.stubGlobal(
		"fetch",
		vi.fn(async () =>
			Response.json({
				nextCursor: null,
				items: [
					{
						id: "a".repeat(24),
						text: TEXT,
						source: "model",
						createdAt: "2026-01-01T00:00:00.000Z",
						updatedAt: "2026-01-01T00:00:00.000Z",
					},
				],
			})
		)
	);
	await renderWithApp(MemoryManager, {}, {
		context: new Map<unknown, unknown>([["settings", writable({ memoryEnabled: true })]]),
	} as never);
});

afterEach(() => {
	document.documentElement.style.fontSize = "";
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("a memory card at 390px with a 130% root font size", () => {
	it("keeps the pill on one line and gives the text most of the card", async () => {
		await expect.element(page.getByText(TEXT)).toBeVisible();
		const text = page.getByText(TEXT).element() as HTMLElement;
		const pill = page.getByText("Remembered for you").element() as HTMLElement;
		const card = text.closest("li") as HTMLElement;

		const lineHeight = parseFloat(getComputedStyle(pill).lineHeight);
		expect(pill.getBoundingClientRect().height).toBeLessThan(lineHeight * 1.5);
		expect(text.getBoundingClientRect().width).toBeGreaterThan(
			card.getBoundingClientRect().width * 0.6
		);
		// Nothing readable pokes out of the screen sideways (the row's hover
		// area extends 8px past the list by design, inside the panel padding).
		expect(text.getBoundingClientRect().right).toBeLessThanOrEqual(390);
		expect(pill.getBoundingClientRect().right).toBeLessThanOrEqual(390);
	});
});
