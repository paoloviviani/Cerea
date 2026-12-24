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
const longReply = (i: number) =>
	`reply number ${i}\n\n## A heading\n\n- one\n- two\n- three\n\n\`\`\`py\na = 1\nb = 2\nc = 3\n\`\`\`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n${"lorem ipsum dolor sit amet ".repeat(8)}`;
const chatOf = (turns: number, reply: (i: number) => string = longReply): SeedMessage[] => [
	{ from: "system", content: "" },
	...Array.from({ length: turns }, (_, i) => [
		{ from: "user" as const, content: `question number ${i}` },
		answer(reply(i)),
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
	seed: (input: { title: string; messages: SeedMessage[] }) => Promise<{ toString(): string }>,
	messages = chatOf(TURNS)
) {
	const id = (await seed({ title: "Long chat", messages })).toString();
	await page.goto(`${E2E_APP_BASE}/conversation/${id}`);
	await expect(page.getByTestId("chat-rail").getByRole("button")).toHaveCount(
		(messages.length - 1) / 2
	);
	await expect.poll(() => gap(page)).toBeLessThan(5);
	return id;
}

const drawnQuestions = (page: Page) => page.locator('[data-message-type="user"]').count();

/** Frames slowed down, so that a jump that draws its way up takes seconds on any machine and
 * something can be done while it is at it. */
const slowFrames = (page: Page) =>
	page.evaluate(() => {
		const frame = window.requestAnimationFrame.bind(window);
		const cancel = window.cancelAnimationFrame.bind(window);
		const waiting = new Map<number, () => void>();
		let next = 0;
		window.requestAnimationFrame = (callback) => {
			const id = ++next;
			let inner = 0;
			const timer = setTimeout(() => (inner = frame(callback)), 150);
			waiting.set(id, () => {
				clearTimeout(timer);
				cancel(inner);
			});
			return id;
		};
		window.cancelAnimationFrame = (id) => waiting.get(id)?.();
	});

/** Do `act` in the page as soon as a jump has drawn its first batch. */
const whenDrawing = (page: Page, act: "wheel" | "send" | { open: string }) =>
	page.evaluate(
		([container, act]) => {
			const count = () => document.querySelectorAll('[data-message-type="user"]').length;
			const before = count();
			const observer = new MutationObserver(() => {
				if (count() <= before) return;
				observer.disconnect();
				if (act === "wheel") {
					document
						.querySelector(container)
						?.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
				} else if (act === "send") {
					(document.querySelector('[aria-label="Send message"]') as HTMLElement).click();
				} else {
					(document.querySelector(`a[href$="${act.open}"]`) as HTMLElement).click();
				}
				Object.assign(window, { actedAt: count() });
			});
			observer.observe(document.body, { childList: true, subtree: true });
		},
		[CONTAINER, act] as const
	);

const actedAt = (page: Page) =>
	page.evaluate(() => (window as unknown as { actedAt?: number }).actedAt);

/** Many frames go by: a jump still on its way would draw more. */
const frames = (page: Page, count: number) =>
	page.evaluate(async (n) => {
		for (let i = 0; i < n; i++) await new Promise((done) => requestAnimationFrame(done));
	}, count);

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

test("a jump to the first turn drawn does not land high", async ({ page, seedConversation }) => {
	await openLongChat(page, seedConversation, chatOf(200));
	await noNativeAnchoring(page);
	// The first one drawn in a freshly opened chat, then the first of a later batch.
	for (const i of [180, 60]) {
		await tick(page, i).click();
		await expectLanded(page, i);
	}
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
	const id = await openLongChat(page, seedConversation);
	await page.getByPlaceholder("Ask anything").fill("go on");
	// The stream ends and the chat is read again from the server.
	const refreshed = page.waitForResponse(
		(response) => response.url().endsWith(`/conversations/${id}/messages?all=true`),
		{ timeout: 45_000 }
	);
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
	await refreshed;
	await expect(page.getByRole("button", { name: "Stop generating" })).toHaveCount(0);
	await expectLanded(page, 3);
	await expect(tick(page, 3)).toHaveAttribute("aria-current", "true");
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

test("a short window has no rail", async ({ page, seedConversation }) => {
	await openLongChat(page, seedConversation);
	await page.setViewportSize({ width: 1200, height: 380 });
	await expect(page.getByTestId("chat-rail")).toBeHidden();
	await page.setViewportSize({ width: 1200, height: 800 });
	await expect(page.getByTestId("chat-rail")).toBeVisible();
});

test.describe("on a touch tablet", () => {
	test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });
	test("there is no rail", async ({ page, seedConversation }) => {
		const id = await seedConversation({ title: "Long chat", messages: chatOf(5) });
		await page.goto(`${E2E_APP_BASE}/conversation/${id.toString()}`);
		await expect(question(page, 4)).toBeVisible();
		await expect(page.getByTestId("chat-rail")).toHaveCount(0);
	});
});

test("the rail's buttons stay off the messages of a narrow column", async ({
	page,
	seedConversation,
}) => {
	await openLongChat(page, seedConversation);
	const clearance = () =>
		page.evaluate(() => {
			const messages = [...document.querySelectorAll('[data-message-type="user"]')];
			const button = document.querySelector('[data-testid="chat-rail"] button') as HTMLElement;
			const box = button.getBoundingClientRect();
			const right = Math.max(...messages.map((el) => el.getBoundingClientRect().right));
			return { gap: box.left - right, width: box.width };
		});
	for (const width of [768, 900, 1024]) {
		await page.setViewportSize({ width, height: 800 });
		await expect.poll(async () => (await clearance()).gap).toBeGreaterThanOrEqual(0);
	}
	await page.setViewportSize({ width: 1440, height: 800 });
	await expect.poll(clearance).toMatchObject({ width: 24 });
	expect((await clearance()).gap).toBeGreaterThanOrEqual(0);
});

for (const anchoring of ["with", "without"]) {
	test(`find during a jump's glide leaves the view where it was, ${anchoring} native anchoring`, async ({
		page,
		seedConversation,
	}) => {
		await openLongChat(page, seedConversation, chatOf(200));
		if (anchoring === "without") await noNativeAnchoring(page);
		// Draws everything from here down, so that the next jump is a glide.
		await tick(page, 60).click();
		await expectLanded(page, 60);
		// Ctrl+F on the third frame of the glide, noting what is at the top just then.
		await page.evaluate((container) => {
			const el = document.querySelector(container) as HTMLElement;
			let scrolls = 0;
			const onScroll = () => {
				if (++scrolls < 3) return;
				el.removeEventListener("scroll", onScroll);
				const top = el.getBoundingClientRect().top;
				const first = [...el.querySelectorAll<HTMLElement>("[data-message-id]")].find(
					(message) => message.getBoundingClientRect().bottom > top + 1
				);
				Object.assign(window, {
					pressed: {
						id: first?.dataset.messageId,
						offset: (first?.getBoundingClientRect().top ?? 0) - top,
					},
				});
				window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true }));
			};
			el.addEventListener("scroll", onScroll);
		}, CONTAINER);
		await tick(page, 150).click();
		await expect(question(page, 0)).toBeAttached();
		const moved = () =>
			page.evaluate((container) => {
				const { pressed } = window as unknown as { pressed: { id: string; offset: number } };
				const el = document.querySelector(container) as HTMLElement;
				const message = el.querySelector(`[data-message-id="${pressed.id}"]`) as HTMLElement;
				return Math.abs(
					message.getBoundingClientRect().top - el.getBoundingClientRect().top - pressed.offset
				);
			}, CONTAINER);
		await expect.poll(moved).toBeLessThan(5);
		// Time for late layout, which is where a second correction of it shows.
		await page.waitForTimeout(1200);
		expect(await moved()).toBeLessThan(5);
		// It had not got there: the glide was under way.
		expect(Math.abs((await offsetOf(page, 150)) - OFFSET)).toBeGreaterThan(50);
	});
}

test("a wheel gesture stops a jump that is drawing its way up", async ({
	page,
	seedConversation,
}) => {
	await openLongChat(page, seedConversation, chatOf(200));
	await slowFrames(page);
	await whenDrawing(page, "wheel");
	await tick(page, 0).click();
	await expect.poll(() => actedAt(page)).toBeGreaterThan(0);
	const drawn = await drawnQuestions(page);
	await frames(page, 10);
	expect(await drawnQuestions(page)).toBe(drawn);
	await expect(question(page, 0)).toHaveCount(0);
	await expect(tick(page, 0)).not.toHaveAttribute("aria-current", "true");
	await expect(tick(page, 0)).not.toHaveAttribute("aria-busy", "true");
});

test("a send during a jump takes the view", async ({ page, seedConversation }) => {
	await openLongChat(page, seedConversation, chatOf(200));
	await page.getByPlaceholder("Ask anything").fill("something new");
	await slowFrames(page);
	await whenDrawing(page, "send");
	await tick(page, 0).click();
	await expect.poll(() => actedAt(page)).toBeGreaterThan(0);
	const sent = page.locator('[data-message-type="user"]', { hasText: "something new" });
	await expect(sent).toBeInViewport();
	await frames(page, 10);
	await expect(sent).toBeInViewport();
	await expect(question(page, 0)).toHaveCount(0);
});

test("a chat switch during a jump leaves the other chat at its end", async ({
	page,
	seedConversation,
}) => {
	const other = (
		await seedConversation({
			title: "Another chat",
			messages: chatOf(40, (i) => `other ${longReply(i)}`),
		})
	).toString();
	await openLongChat(page, seedConversation, chatOf(400));
	await slowFrames(page);
	await whenDrawing(page, { open: `/conversation/${other}` });
	await tick(page, 0).click();
	await expect(page).toHaveURL(new RegExp(other));
	await expect(page.getByTestId("chat-rail").getByRole("button")).toHaveCount(40);
	await expect.poll(() => gap(page)).toBeLessThan(5);
	await frames(page, 10);
	expect(await gap(page)).toBeLessThan(5);
	await expect(tick(page, 39)).toHaveAttribute("aria-current", "true");
	await expect(page.getByTestId("chat-rail").locator("[aria-busy]")).toHaveCount(0);
});

test("the wheel over the rail scrolls the chat", async ({ page, seedConversation }) => {
	await openLongChat(page, seedConversation);
	const top = () => page.locator(CONTAINER).evaluate((el) => el.scrollTop);
	const before = await top();
	await tick(page, 30).hover();
	await page.mouse.wheel(0, -400);
	await expect.poll(async () => before - (await top())).toBeGreaterThan(300);
});

test("the tick clicked is the current one among short turns, until the reader scrolls", async ({
	page,
	seedConversation,
}) => {
	await openLongChat(
		page,
		seedConversation,
		chatOf(60, (i) => `short answer ${i}`)
	);
	await tick(page, 30).click();
	await expect(tick(page, 30)).toHaveAttribute("aria-current", "true");
	await expectLanded(page, 30);
	await expect(tick(page, 30)).toHaveAttribute("aria-current", "true");

	// One that cannot reach the top.
	await tick(page, 58).click();
	await expect(tick(page, 58)).toHaveAttribute("aria-current", "true");
	await expect.poll(() => gap(page)).toBeLessThan(5);
	await page.waitForTimeout(500);
	await expect(tick(page, 58)).toHaveAttribute("aria-current", "true");

	await page.locator(CONTAINER).hover();
	await page.mouse.wheel(0, -600);
	await expect(tick(page, 58)).not.toHaveAttribute("aria-current", "true");
});
