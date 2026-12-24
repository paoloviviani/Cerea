/**
 * The message rail of a chat: a tick per message of the user's, to jump around
 * a long one, also to messages that are not drawn yet (docs/dev/long-chats.md).
 */
import type { Page } from "playwright/test";
import { randomUUID } from "node:crypto";
import { test, expect, buildMessageTree, E2E_APP_BASE, type SeedMessage } from "./fixtures.ts";

const CONTAINER = '[aria-label="Chat messages"]';
const TURNS = 60;
/** Where a jump puts a message below the top of the view (`ANCHOR_TOP_OFFSET_PX`). */
const OFFSET = 50;

const answer = (text: string): SeedMessage => ({
	from: "assistant",
	content: text,
	extra: { updates: [{ type: "finalAnswer", text, interrupted: false }] },
});

/** Replies whose height is only known once their Markdown is rendered. */
const LONG_CHAT: SeedMessage[] = [
	{ from: "system", content: "" },
	...Array.from({ length: TURNS }, (_, i) => [
		{ from: "user" as const, content: `question number ${i}` },
		answer(
			`reply number ${i}\n\n## A heading\n\n- one\n- two\n- three\n\n\`\`\`py\na = 1\nb = 2\nc = 3\n\`\`\`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n${"lorem ipsum dolor sit amet ".repeat(8)}`
		),
	]).flat(),
];

const tick = (page: Page, i: number) =>
	page.getByRole("button", { name: `Go to: question number ${i}`, exact: true });
const question = (page: Page, i: number) =>
	page.locator('[data-message-type="user"]').filter({
		has: page.getByText(`question number ${i}`, { exact: true }),
	});

/** How far the view is from the end. */
const gap = (page: Page) =>
	page.locator(CONTAINER).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);

/** How far below the top of the view the question is. */
function offsetOf(page: Page, i: number) {
	return question(page, i).evaluate(
		(el, container) =>
			el.getBoundingClientRect().top -
			(document.querySelector(container) as HTMLElement).getBoundingClientRect().top,
		CONTAINER
	);
}

/** It is where a jump puts it, and still there a second later. */
async function expectLanded(page: Page, i: number, offset = OFFSET) {
	await expect.poll(async () => Math.abs((await offsetOf(page, i)) - offset)).toBeLessThan(2);
	await page.waitForTimeout(1200);
	expect(Math.abs((await offsetOf(page, i)) - offset)).toBeLessThan(2);
}

/** Safari has no scroll anchoring of its own: nothing but the app holds the view. */
const noNativeAnchoring = (page: Page) =>
	page.addStyleTag({ content: "* { overflow-anchor: none !important }" });

async function openLongChat(
	page: Page,
	seed: (input: { title: string; messages: SeedMessage[] }) => Promise<{ toString(): string }>
) {
	const id = await seed({ title: "Long chat", messages: LONG_CHAT });
	await page.goto(`${E2E_APP_BASE}/conversation/${id.toString()}`);
	await expect(page.getByTestId("chat-rail").getByRole("button")).toHaveCount(TURNS);
	await expect.poll(() => gap(page)).toBeLessThan(5);
}

test("a tick takes the reader to a message that is not drawn, and back", async ({
	page,
	seedConversation,
}) => {
	await openLongChat(page, seedConversation);
	await noNativeAnchoring(page);
	await expect(question(page, 2)).toHaveCount(0);
	await expect(tick(page, TURNS - 1)).toHaveAttribute("aria-current", "true");

	// An early one, with turns above it that are still taking their height.
	await tick(page, 2).click();
	await expectLanded(page, 2);
	await expect(tick(page, 2)).toHaveAttribute("aria-current", "true");

	// The last turn is short: the view stops at the end.
	await tick(page, TURNS - 1).click();
	await expect(question(page, TURNS - 1)).toBeInViewport();
	await expect(tick(page, TURNS - 1)).toHaveAttribute("aria-current", "true");

	// A drawn one, by the keyboard, going up; the focus stays on the tick.
	await tick(page, 30).focus();
	await page.keyboard.press("Enter");
	await expectLanded(page, 30);
	await expect(tick(page, 30)).toBeFocused();
});

test("the first question, far above what is drawn, stays put", async ({
	page,
	seedConversation,
}) => {
	await openLongChat(page, seedConversation);
	await expect(question(page, 0)).toHaveCount(0);
	await tick(page, 0).click();
	await expect(question(page, 0)).toBeInViewport();
	const at = await offsetOf(page, 0);
	await page.waitForTimeout(1200);
	expect(Math.abs((await offsetOf(page, 0)) - at)).toBeLessThan(2);
	await expect(tick(page, 0)).not.toHaveAttribute("aria-busy", "true");
});

test("a jump leaves a streaming answer behind", async ({ page, seedConversation, mockOpenAI }) => {
	await mockOpenAI.setDefaultScenario({
		content: Array.from({ length: 300 }, (_, i) => `streamed line ${i}\n\n`),
		finishReason: "stop",
		chunkDelayMs: 40,
	});
	await openLongChat(page, seedConversation);
	await page.getByPlaceholder("Ask anything").fill("go on");
	await page.getByRole("button", { name: "Send message" }).click();
	await expect(page.getByText("streamed line 30", { exact: true })).toBeAttached();
	// Follow the end, with the button that does.
	const follow = async () => {
		await page.getByRole("button", { name: "Scroll to bottom" }).click();
		await expect.poll(() => gap(page)).toBeLessThan(5);
	};
	await follow();

	// Drawn: a glide. The answer goes on growing below.
	await tick(page, 50).click();
	await expectLanded(page, 50);

	// Back to the end, then to one that has to be drawn first.
	await follow();
	await tick(page, 3).click();
	await expectLanded(page, 3);
	await expect(page.getByText("streamed line 299", { exact: true })).toBeAttached({
		timeout: 20_000,
	});
	expect(Math.abs((await offsetOf(page, 3)) - OFFSET)).toBeLessThan(2);
});

test("a branch switch changes the ticks", async ({ page, seedConversation }) => {
	const stem = buildMessageTree([
		{ from: "system", content: "" },
		{ from: "user", content: "question number 0" },
		answer("first answer"),
		{ from: "user", content: "question number 1" },
		answer("second answer"),
	]);
	const tip = stem[stem.length - 1];
	const above = [...(tip.ancestors as string[]), tip.id as string];
	// Two versions of the third question; the one written last is shown, and has a follow-up.
	const branch = (contents: string[]) => {
		let ancestors = above;
		const messages = contents.map((content, i) => {
			const message = {
				...(i % 2 ? answer(content) : { from: "user", content }),
				id: randomUUID(),
				ancestors,
				children: [] as string[],
				createdAt: new Date(),
				updatedAt: new Date(),
				...(i % 2 ? answer(content).extra : {}),
			};
			ancestors = [...ancestors, message.id];
			return message;
		});
		messages.forEach((message, i) => {
			if (messages[i + 1]) message.children = [messages[i + 1].id];
		});
		return messages;
	};
	const older = branch(["older version", "older answer"]);
	const newer = branch(["newer version", "newer answer", "a follow-up", "its answer"]);
	tip.children = [older[0].id, newer[0].id];
	const id = await seedConversation({
		title: "Branches",
		raw: { messages: [...stem, ...older, ...newer], rootMessageId: stem[0].id },
	});
	await page.goto(`${E2E_APP_BASE}/conversation/${id.toString()}`);

	const ticks = page.getByTestId("chat-rail").getByRole("button");
	await expect(ticks).toHaveCount(4);
	await expect(ticks.last()).toHaveAccessibleName("Go to: a follow-up");
	await page.getByText("2 / 2").locator("..").getByRole("button").first().click();
	await expect(ticks).toHaveCount(3);
	await expect(ticks.last()).toHaveAccessibleName("Go to: older version");
});

test("hovering a tick shows the question and the start of the answer", async ({
	page,
	seedConversation,
}) => {
	await openLongChat(page, seedConversation);
	await tick(page, 4).hover();
	const card = page.getByTestId("chat-rail-preview");
	await expect(card).toContainText("question number 4");
	await expect(card).toContainText("reply number 4 A heading one two three");
	await page.mouse.move(5, 5);
	await expect(card).toHaveCount(0);
});

test("a phone has no rail", async ({ page, seedConversation }) => {
	await openLongChat(page, seedConversation);
	await page.setViewportSize({ width: 400, height: 800 });
	await expect(page.getByTestId("chat-rail")).toHaveCount(0);
});
