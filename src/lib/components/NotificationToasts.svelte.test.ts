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

	it("moves from the top to the bottom at exactly 1728 px", async () => {
		expect((await show(1727, 1000)).bottom).toBeLessThan(500);
		document.body.innerHTML = "";
		expect((await show(1728, 1000)).bottom).toBeGreaterThan(900);
	});

	it("keeps an error on screen when two completions follow it", async () => {
		await page.viewport(360, 640);
		const item = (id: number, title: string, status = "completed") => ({
			id,
			conversationId: `c${id}`,
			title,
			status,
		});
		const screen = await render(NotificationToasts, {
			context: new Map<unknown, unknown>([
				[
					NOTIFICATIONS_CONTEXT_KEY,
					{
						messages: [{ id: 1, text: "Could not move the chat", tone: "error" }],
						items: [item(0, "Broken chat", "error"), item(2, "First"), item(3, "Second")],
						dismiss: () => {},
					},
				],
			]),
		});
		await expect.element(screen.getByText("Could not move the chat")).toBeInTheDocument();
		await expect.element(screen.getByText("Broken chat")).toBeInTheDocument();
		expect(document.body.textContent).not.toContain("Second");
		screen.unmount();
		const later = await render(NotificationToasts, {
			context: new Map<unknown, unknown>([
				[
					NOTIFICATIONS_CONTEXT_KEY,
					{
						messages: [],
						items: [item(0, "Broken chat", "error"), item(1, "First"), item(2, "Second")],
						dismiss: () => {},
					},
				],
			]),
		});
		await expect.element(later.getByText("Broken chat")).toBeInTheDocument();
		await expect.element(later.getByText("Second")).toBeInTheDocument();
		expect(document.body.textContent).not.toContain("First");
	});

	it("shows only the newest two notices, of either kind", async () => {
		await page.viewport(360, 640);
		const link = (id: number, title: string) => ({
			id,
			conversationId: `c${id}`,
			title,
			status: "completed",
		});
		const screen = await render(NotificationToasts, {
			context: new Map<unknown, unknown>([
				[
					NOTIFICATIONS_CONTEXT_KEY,
					{
						messages: [
							{ id: 0, text: "Oldest message", tone: "ok" },
							{ id: 3, text: "Newest message", tone: "ok" },
						],
						items: [link(1, "Older chat"), link(2, "Newer chat")],
						dismiss: () => {},
					},
				],
			]),
		});
		await expect.element(screen.getByText("Newest message")).toBeInTheDocument();
		await expect.element(screen.getByText("Newer chat")).toBeInTheDocument();
		expect(document.body.textContent).not.toContain("Oldest message");
		expect(document.body.textContent).not.toContain("Older chat");
	});
});
