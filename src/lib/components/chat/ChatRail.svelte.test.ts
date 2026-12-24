import { describe, it, expect, vi, afterEach } from "vitest";
import { page, userEvent } from "vitest/browser";
import { tick } from "svelte";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import type { Message } from "#lib/types/Message.ts";
import ChatRail from "./ChatRail.svelte";

const msg = (id: string, from: Message["from"], content: string, extra: Partial<Message> = {}) =>
	({ id, from, content, children: [], ...extra }) as Message;

const chat = (turns: number): Message[] =>
	Array.from({ length: turns }, (_, i) => [
		msg(`q${i}`, "user", `question ${i}`),
		msg(`a${i}`, "assistant", `${THINK_OPEN}secret${THINK_CLOSE}answer ${i}`),
	]).flat();

interface Options {
	width?: number;
	columnWidth?: number;
	columnHeight?: number;
	composerHeight?: number;
	currentId?: string;
	following?: boolean;
}

async function mount(messages: Message[], options: Options = {}) {
	const { width = 1000, columnWidth = 700, columnHeight = 600, ...props } = options;
	await page.viewport(width, 700);
	const column = document.createElement("div");
	column.style.cssText = `position:relative;width:${columnWidth}px;height:${columnHeight}px;margin-left:100px`;
	const scroller = document.createElement("div");
	column.append(scroller);
	document.body.append(column);
	const onjump = vi.fn();
	const screen = await renderWithApp(
		ChatRail,
		{ messages, scroller, composerHeight: 80, onjump, ...props },
		{ baseElement: column }
	);
	await tick();
	const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("nav button")];
	return { screen, onjump, buttons, column };
}

afterEach(async () => {
	await unmountRendered();
	document.body.innerHTML = "";
});

const preview = () => document.querySelector('[data-testid="chat-rail-preview"]');

describe("ChatRail", () => {
	it("is not there under three messages of the user's", async () => {
		await mount([...chat(2), msg("w", "user", "woken", { origin: "wake" })]);
		expect(document.querySelector("nav")).toBeNull();
	});

	it("is not there below the md breakpoint", async () => {
		await mount(chat(5), { width: 600 });
		expect(document.querySelector("nav")).toBeNull();
	});

	it("is a labelled nav with one button per message, one tab stop, and the current one said", async () => {
		const { buttons } = await mount(chat(4));
		expect(document.querySelector("nav")?.getAttribute("aria-label")).toBe("Your messages");
		expect(buttons().map((b) => b.getAttribute("aria-label"))).toEqual(
			[0, 1, 2, 3].map((i) => `Go to: question ${i}`)
		);
		expect(buttons().filter((b) => b.tabIndex === 0)).toHaveLength(1);
		await expect
			.poll(() => buttons().filter((b) => b.getAttribute("aria-current") === "true"))
			.toHaveLength(1);
	});

	it("has 24px buttons with room beside the messages, and stays in the padding without", async () => {
		for (const [columnWidth, buttonWidth, reach] of [
			[700, 18, 20],
			[850, 24, 27],
		]) {
			const { buttons, column } = await mount(chat(4), { columnWidth });
			const box = buttons()[0].getBoundingClientRect();
			expect(box.width).toBe(buttonWidth);
			expect(column.getBoundingClientRect().right - box.left).toBeLessThanOrEqual(reach);
			// The hovered line is wider than a narrow button, and not cut.
			await userEvent.hover(buttons()[0]);
			const line = buttons()[0].firstElementChild as HTMLElement;
			await expect.poll(() => line.getBoundingClientRect().width).toBe(20);
			const list = buttons()[0].parentElement as HTMLElement;
			expect(line.getBoundingClientRect().left).toBeGreaterThanOrEqual(
				list.getBoundingClientRect().left
			);
			await unmountRendered();
			document.body.innerHTML = "";
		}
	});

	it("is not shown with under 100px of room", async () => {
		for (const options of [{ columnHeight: 380 }, { composerHeight: 450 }]) {
			const { buttons } = await mount(chat(4), options);
			await expect.poll(() => getComputedStyle(buttons()[0]).visibility).toBe("hidden");
			await unmountRendered();
			document.body.innerHTML = "";
		}
	});

	it("says the message jumped to, or else the last one while following, is current", async () => {
		const current = (buttons: HTMLButtonElement[]) =>
			buttons.findIndex((b) => b.getAttribute("aria-current") === "true");
		for (const [options, index] of [
			[{ following: true }, 3],
			[{ following: true, currentId: "q1" }, 1],
			[{ currentId: "q2" }, 2],
		] as const) {
			const { buttons } = await mount(chat(4), options);
			await expect.poll(() => current(buttons())).toBe(index);
			await unmountRendered();
			document.body.innerHTML = "";
		}
	});

	it("moves with the arrow keys, jumps with Enter and Space, and keeps the focus", async () => {
		const { buttons, onjump } = await mount(chat(5));
		buttons()[0].focus();
		await userEvent.keyboard("{ArrowDown}{ArrowDown}");
		expect(document.activeElement).toBe(buttons()[2]);
		expect(buttons().map((b) => b.tabIndex)).toEqual([-1, -1, 0, -1, -1]);
		await userEvent.keyboard("{Enter}");
		expect(onjump).toHaveBeenLastCalledWith("q2");
		expect(document.activeElement).toBe(buttons()[2]);
		await userEvent.keyboard("{End}");
		expect(document.activeElement).toBe(buttons()[4]);
		await userEvent.keyboard(" ");
		expect(onjump).toHaveBeenLastCalledWith("q4");
		await userEvent.keyboard("{Home}{ArrowUp}");
		expect(document.activeElement).toBe(buttons()[0]);
	});

	it("shows the question and the start of the answer on focus, until Escape", async () => {
		const { buttons } = await mount(chat(3));
		expect(preview()).toBeNull();
		buttons()[0].focus();
		await userEvent.keyboard("{ArrowDown}");
		await expect.poll(() => preview()?.textContent).toContain("question 1");
		expect(preview()?.textContent).toContain("answer 1");
		expect(preview()?.textContent).not.toContain("secret");
		await userEvent.keyboard("{Escape}");
		expect(preview()).toBeNull();
	});

	it("shows the preview on hover, inside the column", async () => {
		const { buttons, column } = await mount(chat(3));
		await userEvent.hover(buttons()[2]);
		await expect.poll(() => preview()?.textContent).toContain("question 2");
		const card = (preview() as Element).getBoundingClientRect();
		const box = column.getBoundingClientRect();
		expect(card.top).toBeGreaterThanOrEqual(box.top);
		expect(card.bottom).toBeLessThanOrEqual(box.bottom);
		expect(card.right).toBeLessThan(buttons()[2].getBoundingClientRect().left + 1);
		await userEvent.unhover(buttons()[2]);
		await expect.poll(preview).toBeNull();
	});

	it("shrinks its rows for many messages, then scrolls in itself", async () => {
		const { buttons } = await mount(chat(300));
		const list = buttons()[0].parentElement as HTMLElement;
		expect(buttons()[0].getBoundingClientRect().height).toBeCloseTo(3, 0);
		expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
		buttons()[0].focus();
		await userEvent.keyboard("{End}");
		const last = buttons()[299].getBoundingClientRect();
		expect(last.bottom).toBeLessThanOrEqual(list.getBoundingClientRect().bottom + 1);
	});
});
