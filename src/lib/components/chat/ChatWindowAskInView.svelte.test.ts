import ChatWindow from "./ChatWindow.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage } from "vitest/browser";
import { CONVERSATIONS_CONTEXT_KEY } from "#lib/stores/conversations.svelte.ts";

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
			url: `https://example.com/a/rather/long/address/${"x".repeat(200)}`,
			reason: "submit",
			siteScope: true,
			taskScope: true,
		},
	},
};
const turn = (content: string, updates: unknown[]) => [
	...earlier,
	{ id: "u1", from: "user", content: "save it", ancestors: ["u0", "a0"], children: ["a1"] },
	{ id: "a1", from: "assistant", content, ancestors: ["u0", "a0", "u1"], children: [], updates },
];

const settle = () => new Promise((resolve) => setTimeout(resolve, 600));

async function mount() {
	await (browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(
		360,
		640
	);
	const props = { models: [model], currentModel: model };
	const screen = await renderWithApp(ChatWindow, { ...props, messages: earlier } as never, {
		page: { route: { id: "/conversation/[id]" }, params: { id: "c1" }, data: {} },
		context: new Map<unknown, unknown>([
			["settings", writable({ directPaste: false })],
			[CONVERSATIONS_CONTEXT_KEY, { list: [] }],
		]),
	});
	screen.container.style.cssText = "display:flex;flex-direction:column;height:640px";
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
	await settle();
	return { screen, scroller, show, hidden };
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
