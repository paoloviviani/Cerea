import "../../styles/main.css";
import NotificationToasts from "./NotificationToasts.svelte";
import { NOTIFICATIONS_CONTEXT_KEY } from "#lib/stores/notifications.svelte.ts";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import { describe, expect, it } from "vitest";

async function show(width: number, height: number): Promise<DOMRect> {
	await page.viewport(width, height);
	const screen = await render(NotificationToasts, {
		context: new Map<unknown, unknown>([
			[
				NOTIFICATIONS_CONTEXT_KEY,
				{
					messages: [],
					items: [
						{
							id: 1,
							conversationId: "c1",
							title: "Another chat with a title long enough to fill the notice",
							status: "completed",
						},
					],
					dismiss: () => {},
				},
			],
		]),
	});
	return screen.getByRole("link").element().getBoundingClientRect();
}

describe("NotificationToasts", () => {
	it.each([
		["the browser extension's side panel", 360, 640],
		["a narrow window", 1000, 700],
		["a laptop window", 1440, 900],
	])("stays off the composer and the header in %s", async (_name, width, height) => {
		const box = await show(width, height);
		// Below the header (64 px) and well above the composer's Send and Stop.
		expect(box.top).toBeGreaterThanOrEqual(64);
		expect(box.bottom).toBeLessThan(height / 2);
	});

	it("stays at the bottom right of a wide window", async () => {
		const box = await show(1920, 1000);
		expect(box.bottom).toBeGreaterThan(900);
		// The composer: 768 px, centred beside the 340 px sidebar.
		expect(box.left).toBeGreaterThan(340 + (1920 - 340) / 2 + 768 / 2);
	});
});
