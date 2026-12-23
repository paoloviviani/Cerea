import ChatWindow from "./ChatWindow.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage } from "vitest/browser";
import { CONVERSATIONS_CONTEXT_KEY } from "#lib/stores/conversations.svelte.ts";
import { registerQuestion, unregisterQuestion } from "#lib/stores/pendingQuestion.ts";
import { ChatScroll } from "#lib/utils/scroll/chatScroll.svelte.ts";
import type { StickToBottomController } from "#lib/utils/scroll/stickToBottom.ts";

/**
 * A card that waits for an answer is in view in a narrow panel (360 by 640): read mode parks
 * the view at the turn's start, which left Allow and Deny behind the composer.
 */
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));
vi.mock("#lib/stores/mcpServers.ts", async () => {
	const { writable } = await import("svelte/store");
	const { vi } = await import("vitest");
	return {
		allMcpServers: writable([]),
		selectedServerIds: writable(new Set<string>()),
		enabledServers: writable([]),
		enabledServersCount: writable(0),
		mcpServersLoaded: writable(true),
		toggleServer: vi.fn(),
		disableAllServers: vi.fn(),
		healthCheckServer: vi.fn(async () => ({ status: "unknown" })),
	};
});
vi.mock("#lib/stores/mcpConnectors.ts", async () => {
	const { writable } = await import("svelte/store");
	const { vi } = await import("vitest");
	return {
		connectors: writable([]),
		connectorsLoaded: writable(true),
		connectorsFailed: writable(false),
		selectedConnectorIds: writable(new Set<string>()),
		enabledConnectors: writable([]),
		enabledConnectorsCount: writable(0),
		totalEnabledMcpCount: writable(0),
		refreshConnectors: vi.fn(async () => {}),
		toggleConnector: vi.fn(),
		disableAllConnectors: vi.fn(),
		selectConnector: vi.fn(),
		migrateCustomServers: vi.fn(async () => 0),
		addConnector: vi.fn(async () => ({})),
	};
});

beforeEach(() => {
	vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
});
afterEach(() => vi.unstubAllGlobals());

const model = { id: "m", name: "M", displayName: "M", providers: [] } as never;
const long = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of the page.`).join("\n\n");
const earlier = [
	{ id: "u0", from: "user", content: "hello", children: ["a0"] },
	{ id: "a0", from: "assistant", content: long, ancestors: ["u0"], children: ["u1"] },
];
const asking = {
	type: "elicitation",
	subtype: "request",
	toolUuid: "call-1",
	request: {
		elicitationId: "11111111-1111-4111-8111-111111111111",
		server: "browser_act",
		mode: "form",
		message: "Click Save on the contact form",
		fields: [],
		toolApproval: { tool: "browser_act", args: {} },
		browse: {
			sentence: "Click Save on the contact form",
			site: "example.com",
			url: "https://example.com/contact",
			reason: "submit",
			siteScope: true,
			taskScope: true,
		},
	},
};
const askingToo = {
	...asking,
	toolUuid: "call-2",
	request: { ...asking.request, elicitationId: "22222222-2222-4222-8222-222222222222" },
};
/** The same card with a picture of the page, which arrives after the card. */
const PIXEL =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const withPicture = (of: typeof asking) => ({
	...of,
	request: {
		...of.request,
		browse: { ...of.request.browse, screenshot: { mime: "image/png", base64: PIXEL } },
	},
});
/** Taller than the space above the composer at 360 by 640. */
const tall = {
	...asking,
	request: {
		...asking.request,
		browse: {
			...asking.request.browse,
			url: `https://example.com/a/rather/long/address/${"x".repeat(200)}`,
		},
	},
};
const turn = (content: string, updates: unknown[]) => [
	...earlier,
	{ id: "u1", from: "user", content: "save it", ancestors: ["u0", "a0"], children: ["a1"] },
	{ id: "a1", from: "assistant", content, ancestors: ["u0", "a0", "u1"], children: [], updates },
];

const settle = () => new Promise((resolve) => setTimeout(resolve, 600));

async function mount(width = 360, height = 640, using = model) {
	await (browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(
		width,
		height
	);
	const props = { models: [using], currentModel: using };
	const screen = await renderWithApp(ChatWindow, { ...props, messages: earlier } as never, {
		page: { route: { id: "/conversation/[id]" }, params: { id: "c1" }, data: {} },
		context: new Map<unknown, unknown>([
			["settings", writable({ directPaste: false })],
			[CONVERSATIONS_CONTEXT_KEY, { list: [] }],
		]),
	});
	screen.container.style.cssText = `display:flex;flex-direction:column;height:${height}px`;
	const scroller = screen.container.querySelector(".chat-scroller") as HTMLElement;
	const show = async (messages: unknown[]) => {
		await screen.rerender({ ...props, messages, loading: true } as never);
		await settle();
	};
	/** The buttons' bottom edge against the composer's top edge: positive is hidden. */
	const hidden = () => {
		const composer = screen.container.querySelector(".composer-fade") as HTMLElement;
		const buttons = [...screen.container.querySelectorAll("button")].filter((b) =>
			/^(Deny|Allow this action)$/.test(b.textContent?.trim() ?? "")
		);
		expect(buttons).toHaveLength(2);
		return (
			Math.max(...buttons.map((b) => b.getBoundingClientRect().bottom)) -
			composer.getBoundingClientRect().top
		);
	};
	const cards = () => [...screen.container.querySelectorAll<HTMLElement>("[data-ask-card]")];
	/** As `hidden`, for one card of several. */
	const hiddenIn = (card: HTMLElement) => {
		const composer = screen.container.querySelector(".composer-fade") as HTMLElement;
		const allow = [...card.querySelectorAll("button")].find(
			(b) => b.textContent?.trim() === "Allow this action"
		) as HTMLButtonElement;
		return allow.getBoundingClientRect().bottom - composer.getBoundingClientRect().top;
	};
	/** A picture that turns out taller than the card was laid out for. */
	const pictureArrives = async (card: HTMLElement) => {
		const picture = card.querySelector("img") as HTMLImageElement;
		picture.style.height = "40px";
		picture.dispatchEvent(new Event("load"));
		await settle();
	};
	await settle();
	return { screen, scroller, show, hidden, cards, hiddenIn, pictureArrives };
}

describe("a card that waits for an answer, at 360 by 640", () => {
	it("has its buttons above the composer", async () => {
		const { screen, show, hidden } = await mount();
		await show(turn("", []));
		await show(turn(long.slice(0, 200), [asking]));
		await vi.waitFor(() => expect(hidden()).toBeLessThanOrEqual(0));
		screen.unmount();
	});

	it("leaves a reader who scrolled up where they are", async () => {
		const { screen, scroller, show, hidden } = await mount();
		await show(turn("", []));
		scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }));
		scroller.scrollTop -= 200;
		await settle();
		const at = scroller.scrollTop;
		await show(turn(long.slice(0, 200), [asking]));
		expect(scroller.scrollTop).toBe(at);
		expect(hidden()).toBeGreaterThan(0);
		screen.unmount();
	});
});

describe("the composer beside an open side panel", () => {
	it("keeps the model's name whole, with no room held for buttons that are not there", async () => {
		const named = { id: "g", name: "g", displayName: "GPT-OSS 120B", providers: [] } as never;
		const { screen } = await mount(1280, 800, named);
		// The chat column a desktop window is left with beside a file.
		screen.container.style.width = "340px";
		const name = () =>
			[...screen.container.querySelectorAll<HTMLElement>("button span.truncate")].find(
				(span) => span.textContent === "GPT-OSS 120B"
			) as HTMLElement;
		await vi.waitFor(() => expect(name()).toBeTruthy());
		await settle();
		expect(name().scrollWidth).toBeLessThanOrEqual(name().clientWidth);
		screen.unmount();
	});
});

describe("the jump arrows and a waiting card, at 360 by 640", () => {
	it("do not sit on the card's buttons", async () => {
		const { screen, scroller, show } = await mount();
		await show(turn("", []));
		await show(turn(long.slice(0, 200), [asking]));
		await settle();
		// Far enough for both arrows: scrolled up, with the card's buttons still on screen.
		const more = document.createElement("div");
		more.style.height = "600px";
		screen.container.querySelector("[data-ask-card]")?.closest("[data-message-id]")?.after(more);
		scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
		scroller.scrollTop -= 1;
		await settle();
		const arrows = () =>
			[...screen.container.querySelectorAll<HTMLElement>("button")].filter((b) =>
				/^Scroll/i.test(b.getAttribute("aria-label") ?? "")
			);
		await vi.waitFor(() => expect(arrows().length).toBeGreaterThan(0));
		await vi.waitFor(() => {
			for (const arrow of arrows()) expect(arrow.getClientRects()).toHaveLength(0);
		});
		// Once the card is off screen they are back.
		scroller.scrollTop = 0;
		await vi.waitFor(() => expect(arrows().some((a) => a.getClientRects().length > 0)).toBe(true));
		screen.unmount();
	});

	it("counts buttons behind the composer as off screen, also when it is measured after the card", async () => {
		const container = document.createElement("div");
		container.style.cssText = "height: 400px; width: 360px; overflow-y: auto";
		container.innerHTML =
			'<div style="height: 340px"></div><div data-ask-card="x"><button style="height: 40px">Deny</button></div>';
		document.body.append(container);
		const scroll = new ChatScroll();
		const attached = scroll.attach(container);
		const stop = scroll.revealAsk(container.querySelector("button") as HTMLElement);
		await vi.waitFor(() => expect(scroll.askOnScreen).toBe(true));
		scroll.setComposerHeight(114);
		await vi.waitFor(() => expect(scroll.askOnScreen).toBe(false));
		scroll.setComposerHeight(10);
		await vi.waitFor(() => expect(scroll.askOnScreen).toBe(true));
		stop();
		expect(scroll.askOnScreen).toBe(false);
		attached.destroy();
		container.remove();
	});
});

describe("a card drawn inside a session's card", () => {
	it("keeps the jump arrows off its buttons without moving the view", async () => {
		const container = document.createElement("div");
		container.style.cssText = "height: 400px; width: 360px; overflow-y: auto";
		container.innerHTML =
			'<div style="height: 600px"></div><div><button style="height: 40px">Allow once</button></div>';
		document.body.append(container);
		const scroll = new ChatScroll();
		const attached = scroll.attach(container);
		container.scrollTop = 0;
		await settle();
		const stop = scroll.keepClearOfAsk(container.querySelector("button") as HTMLElement);
		await settle();
		expect(container.scrollTop).toBe(0);
		expect(scroll.askOnScreen).toBe(false);
		container.scrollTop = 240;
		await vi.waitFor(() => expect(scroll.askOnScreen).toBe(true));
		stop();
		expect(scroll.askOnScreen).toBe(false);
		attached.destroy();
		container.remove();
	});
});

describe("how far a waiting card may move the view", () => {
	it("leaves a reader of a long reply in a wide window where they are", async () => {
		const { screen, scroller, show, hidden } = await mount(1000, 640);
		await show(turn("", []));
		const at = scroller.scrollTop;
		await show(turn(long, [{ type: "stream", token: long }, asking]));
		expect(scroller.scrollTop).toBe(at);
		expect(hidden()).toBeGreaterThan(0);
		screen.unmount();
	});

	it("keeps the top of a card taller than the space in view", async () => {
		const { screen, scroller, show, hidden, cards } = await mount();
		await show(turn("", []));
		await show(turn(long.slice(0, 200), [tall]));
		const [card] = cards();
		const top = () => card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
		await vi.waitFor(() => expect(top()).toBeLessThan(40));
		expect(top()).toBeGreaterThanOrEqual(-1);
		expect(hidden()).toBeGreaterThan(0);
		screen.unmount();
	});

	it("does not move again when the card grows under the reader's hands", async () => {
		const { screen, scroller, show, hidden, cards } = await mount();
		await show(turn("", []));
		await show(turn(long.slice(0, 200), [asking]));
		await vi.waitFor(() => expect(hidden()).toBeLessThanOrEqual(0));
		const at = scroller.scrollTop;
		// As "Show details" or a late line does.
		const more = document.createElement("div");
		more.style.height = "80px";
		cards()[0].prepend(more);
		await settle();
		expect(hidden()).toBeGreaterThan(0);
		expect(scroller.scrollTop).toBe(at);
		screen.unmount();
	});

	it("moves again for a picture that loads, unless the card was touched", async () => {
		for (const touched of [false, true]) {
			const { screen, scroller, show, hidden, cards, pictureArrives } = await mount();
			await show(turn("", []));
			await show(turn(long.slice(0, 200), [withPicture(asking)]));
			await vi.waitFor(() => expect(hidden()).toBeLessThanOrEqual(0));
			const at = scroller.scrollTop;
			if (touched) cards()[0].dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			await pictureArrives(cards()[0]);
			if (touched) expect(scroller.scrollTop).toBe(at);
			else expect(hidden()).toBeLessThanOrEqual(0);
			screen.unmount();
		}
	});

	it("brings up the first of several cards, then the next once that one is answered", async () => {
		const { screen, show, cards, hiddenIn } = await mount();
		await show(turn("", []));
		await show(turn(long.slice(0, 200), [asking, askingToo]));
		await vi.waitFor(() => expect(hiddenIn(cards()[0])).toBeLessThanOrEqual(0));
		expect(hiddenIn(cards()[1])).toBeGreaterThan(0);
		const answered = {
			type: "elicitation",
			subtype: "resolved",
			elicitationId: asking.request.elicitationId,
			action: "accept",
			resolution: "user",
		};
		await show(turn(long.slice(0, 200), [asking, askingToo, answered]));
		await vi.waitFor(() => expect(cards()).toHaveLength(1));
		await vi.waitFor(() => expect(hiddenIn(cards()[0])).toBeLessThanOrEqual(0));
		screen.unmount();
	});

	it("does nothing while the focus is in another card", async () => {
		const { screen, scroller, show, cards, hiddenIn, pictureArrives } = await mount();
		await show(turn("", []));
		await show(turn(long.slice(0, 200), [withPicture(asking), askingToo]));
		await vi.waitFor(() => expect(hiddenIn(cards()[0])).toBeLessThanOrEqual(0));
		cards()[1].querySelector("button")?.focus({ preventScroll: true });
		const at = scroller.scrollTop;
		await pictureArrives(cards()[0]);
		expect(scroller.scrollTop).toBe(at);
		screen.unmount();
	});
});

describe("a user who is scrolling, or has", () => {
	it.each([
		["down, short of the end", 40],
		["up, by less than a drag", -40],
	])("is left where they are after moving %s", async (_, by) => {
		const { screen, scroller, show } = await mount();
		await show(turn("", []));
		await show(turn(long, [{ type: "stream", token: long }]));
		scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: by, bubbles: true }));
		scroller.scrollTop += by;
		await settle();
		const at = scroller.scrollTop;
		await show(turn(long, [{ type: "stream", token: long }, asking]));
		expect(scroller.scrollTop).toBe(at);
		screen.unmount();
	});

	it("is not moved under a finger on the transcript", async () => {
		const { screen, scroller, show, hidden } = await mount();
		await show(turn("", []));
		const touch = new Touch({ identifier: 1, target: scroller, clientX: 100, clientY: 200 });
		scroller.dispatchEvent(new TouchEvent("touchstart", { touches: [touch], bubbles: true }));
		const at = scroller.scrollTop;
		await show(turn(long.slice(0, 200), [asking]));
		expect(scroller.scrollTop).toBe(at);
		expect(hidden()).toBeGreaterThan(0);
		// The finger lifts without having moved the view: the card is looked at again.
		scroller.dispatchEvent(new TouchEvent("touchend", { bubbles: true }));
		await vi.waitFor(() => expect(hidden()).toBeLessThanOrEqual(0));
		screen.unmount();
	});

	it("a pixel of upward movement is not reading", async () => {
		const { screen, scroller, show, hidden } = await mount();
		await show(turn("", []));
		await show(turn(long, [{ type: "stream", token: long }]));
		scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
		scroller.scrollTop -= 1;
		await settle();
		await show(turn(long, [{ type: "stream", token: long }, asking]));
		await vi.waitFor(() => expect(hidden()).toBeLessThanOrEqual(0));
		screen.unmount();
	});
});

/** The scroll controller alone, detached at the top, with cards placed by hand. */
async function bare(width = 360) {
	await (browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(
		width,
		640
	);
	const scroller = document.createElement("div");
	scroller.style.cssText = "height:300px;overflow-y:auto";
	scroller.innerHTML = '<div><div style="height:600px"></div></div>';
	document.body.append(scroller);
	const chat = new ChatScroll();
	const attached = chat.attach(scroller);
	chat.notifyBranchSwitch();
	scroller.scrollTop = 0;
	const card = (id: string) => {
		const el = document.createElement("div");
		el.dataset.askCard = id;
		el.innerHTML = '<div style="height:40px"><button>Allow</button></div>';
		scroller.firstElementChild?.append(el);
		return el;
	};
	const actions = (el: HTMLElement) => el.firstElementChild as HTMLElement;
	const done = () => {
		attached.destroy();
		scroller.remove();
	};
	return { chat, scroller, card, actions, done };
}

describe("a narrow pane in a wide window", () => {
	it.each([true, false])("brings the card up only in the pane (narrowPane %s)", async (narrow) => {
		const { chat, scroller, card, actions, done } = await bare(1280);
		chat.narrowPane = narrow;
		const stop = chat.revealAsk(actions(card("one")));
		await settle();
		if (narrow) expect(scroller.scrollTop).toBeGreaterThan(0);
		else expect(scroller.scrollTop).toBe(0);
		stop();
		done();
	});
});

describe("when a card is looked at again", () => {
	it("is brought up later when focus in another card held it back", async () => {
		const { chat, scroller, card, actions, done } = await bare();
		const [first, second] = [card("one"), card("two")];
		const stopSecond = chat.revealAsk(actions(second));
		second.querySelector("button")?.focus({ preventScroll: true });
		await settle();
		scroller.scrollTop = 0;
		const stopFirst = chat.revealAsk(actions(first));
		await settle();
		expect(scroller.scrollTop).toBe(0);
		// The other card is answered: it goes, and the first is looked at again.
		stopSecond();
		second.remove();
		await settle();
		expect(scroller.scrollTop).toBeGreaterThan(0);
		stopFirst();
		done();
	});

	it("ignores focus left in a card that is no longer open", async () => {
		const { chat, scroller, card, actions, done } = await bare();
		const answered = card("answered");
		answered.querySelector("button")?.focus({ preventScroll: true });
		scroller.scrollTop = 0;
		const open = card("open");
		const stop = chat.revealAsk(actions(open));
		await settle();
		expect(scroller.scrollTop).toBeGreaterThan(0);
		stop();
		done();
	});

	it("does not move again for a remounted card's picture", async () => {
		const { chat, scroller, card, actions, done } = await bare();
		const el = card("one");
		const stop = chat.revealAsk(actions(el));
		await settle();
		stop();
		const again = chat.revealAsk(actions(el));
		await settle();
		scroller.scrollTop = 0;
		await settle();
		el.dispatchEvent(new Event("load"));
		await settle();
		expect(scroller.scrollTop).toBe(0);
		again();
		done();
	});

	it("leaves a glide to finish when a picture loads", async () => {
		const { chat, scroller, card, actions, done } = await bare();
		const el = card("one");
		const stop = chat.revealAsk(actions(el));
		await settle();
		scroller.scrollTop = 0;
		await settle();
		// More below the card, so bringing the card up would stop short of where the glide goes.
		const below = document.createElement("div");
		below.style.height = "600px";
		scroller.firstElementChild?.append(below);
		// A glide to a reading position, as the landing of a send is.
		const { controller } = chat as unknown as { controller: StickToBottomController };
		const end = scroller.scrollHeight - scroller.clientHeight;
		controller.animateTo(end);
		el.dispatchEvent(new Event("load"));
		await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThanOrEqual(end - 1));
		stop();
		done();
	});
});

describe("cards outside the transcript", () => {
	it("leaves the view alone for a question docked in the composer", async () => {
		const { screen, scroller, show } = await mount();
		await show(turn("", []));
		await show(turn(long, []));
		const at = scroller.scrollTop;
		const elicitationId = "33333333-3333-4333-8333-333333333333";
		registerQuestion("c1", {
			elicitationId,
			server: "ask_user",
			mode: "form",
			message: "Which one?",
			fields: [
				{
					kind: "select",
					name: "q0",
					title: "Which one?",
					required: true,
					multiple: false,
					options: [{ value: "a", label: "The first" }],
				},
			],
		});
		await expect.element(screen.getByText("The first")).toBeInTheDocument();
		await settle();
		expect(scroller.scrollTop).toBe(at);
		unregisterQuestion(elicitationId);
		screen.unmount();
	});

	it("ignores a card the scroll container does not hold", async () => {
		await (
			browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }
		).viewport(360, 640);
		const scroller = document.createElement("div");
		scroller.style.cssText = "height:300px;overflow-y:auto";
		scroller.innerHTML = '<div style="height:2000px"></div>';
		const docked = document.createElement("div");
		docked.dataset.askCard = "docked";
		docked.innerHTML = "<div>Allow</div>";
		document.body.append(scroller, docked);
		const chat = new ChatScroll();
		const attached = chat.attach(scroller);
		chat.notifyBranchSwitch(); // detached, as read mode leaves it
		scroller.scrollTop = 0;
		const stop = chat.revealAsk(docked.firstElementChild as HTMLElement);
		await settle();
		expect(scroller.scrollTop).toBe(0);
		stop();
		attached.destroy();
		scroller.remove();
		docked.remove();
	});
});
