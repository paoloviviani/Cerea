/**
 * A long chat opens with only its newest messages drawn, and draws older ones
 * as the reader goes up (docs/dev/long-chats.md).
 */
import type { Page } from "playwright/test";
import { test, expect, E2E_APP_BASE } from "./fixtures.ts";

const CONTAINER = '[aria-label="Chat messages"]';
const MESSAGES = `${CONTAINER} [data-message-id]`;
const TURNS = 60;

const LONG_CHAT = [
	{ from: "system" as const, content: "" },
	...Array.from({ length: TURNS }, (_, i) => {
		const reply = `reply number ${i}\n\n${"lorem ipsum dolor sit amet ".repeat(8)}`;
		return [
			{ from: "user" as const, content: `question number ${i}` },
			{
				from: "assistant" as const,
				content: reply,
				extra: { updates: [{ type: "finalAnswer", text: reply, interrupted: false }] },
			},
		];
	}).flat(),
];

/** Scrolls to the top of what is drawn as a reader does, and says where the
 * first drawn message sits, in the same task, before anything can react. */
function scrollToTop(page: Page) {
	return page.evaluate(
		({ container, messages }) => {
			const el = document.querySelector(container) as HTMLElement;
			el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
			el.scrollTop = 0;
			const first = document.querySelector(messages) as HTMLElement;
			return { id: first.dataset.messageId as string, y: first.getBoundingClientRect().top };
		},
		{ container: CONTAINER, messages: MESSAGES }
	);
}

test("a long chat draws its newest messages first and older ones on the way up", async ({
	page,
	seedConversation,
	mockOpenAI,
}) => {
	await mockOpenAI.setDefaultScenario({ content: ["fresh ", "answer"], finishReason: "stop" });
	const id = await seedConversation({ title: "Long chat", messages: LONG_CHAT });
	await page.goto(`${E2E_APP_BASE}/conversation/${id.toString()}`);

	const messages = page.locator(MESSAGES);
	await expect(page.getByText(`question number ${TURNS - 1}`, { exact: true })).toBeInViewport();
	await expect(messages).toHaveCount(40);
	await expect(page.getByText("question number 0", { exact: true })).toHaveCount(0);
	await expect
		.poll(() =>
			page.locator(CONTAINER).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2)
		)
		.toBe(true);

	// Each trip to the top draws another batch and leaves what was there in place.
	for (const count of [80, 120]) {
		const anchor = await scrollToTop(page);
		await expect(messages).toHaveCount(count);
		const held = page.locator(`[data-message-id="${anchor.id}"]`);
		await expect
			.poll(async () =>
				Math.abs((await held.evaluate((el) => el.getBoundingClientRect().top)) - anchor.y)
			)
			.toBeLessThan(2);
	}
	await scrollToTop(page);
	await expect(page.getByText("question number 0", { exact: true })).toBeInViewport();

	await page.getByPlaceholder("Ask anything").fill("one more");
	await page.getByRole("button", { name: "Send message" }).click();
	await expect(page.locator('[data-message-role="assistant"]').last()).toContainText(
		"fresh answer",
		{ timeout: 15_000 }
	);
	await expect(page.getByText("one more", { exact: true })).toBeInViewport();
});
