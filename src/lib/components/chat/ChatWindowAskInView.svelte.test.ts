import ChatWindow from "./ChatWindow.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage } from "vitest/browser";
import { CONVERSATIONS_CONTEXT_KEY } from "#lib/stores/conversations.svelte.ts";
import { registerQuestion, unregisterQuestion } from "#lib/stores/pendingQuestion.ts";
import { ChatScroll } from "#lib/utils/scroll/chatScroll.svelte.ts";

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

async function mount(width = 360, height = 640) {
	await (browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(
		width,
		height
	);
	const props = { models: [model], currentModel: model };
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
