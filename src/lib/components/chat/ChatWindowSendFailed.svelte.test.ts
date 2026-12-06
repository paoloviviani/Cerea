import ChatWindow from "./ChatWindow.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage } from "@vitest/browser/context";
import { CONVERSATIONS_CONTEXT_KEY } from "$lib/stores/conversations.svelte";
import { sidePane } from "$lib/stores/sidePane.svelte";

// Same mocks as ChatWindow.svelte.test.ts: ChatWindow reaches the MCP stores,
// which read `$env/dynamic/public` and kick off a module-scope
// `refreshMcpServers()` fetch on import; the client project runs in a real
// browser where no SvelteKit env or API exists.
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));
vi.mock("$lib/stores/mcpServers", async () => {
	const { writable, derived } = await import("svelte/store");
	const { vi } = await import("vitest");
	const allMcpServers = writable([]);
	const selectedServerIds = writable(new Set<string>());
	const enabledServers = derived([allMcpServers, selectedServerIds], ([$a, $s]) =>
		($a as { id: string }[]).filter((s) => ($s as Set<string>).has(s.id))
	);
	return {
		allMcpServers,
		selectedServerIds,
		enabledServers,
		enabledServersCount: derived(enabledServers, ($enabled) => ($enabled as unknown[]).length),
		mcpServersLoaded: writable(true),
		toggleServer: vi.fn(),
		disableAllServers: vi.fn(),
		healthCheckServer: vi.fn(async () => ({ status: "unknown" })),
	};
});
vi.mock("$lib/stores/mcpConnectors", async () => {
	const { writable, derived } = await import("svelte/store");
	const connectors = writable([]);
	const selectedConnectorIds = writable(new Set<string>());
	const enabledConnectors = derived([connectors, selectedConnectorIds], ([$a, $s]) =>
		($a as { id: string }[]).filter((c) => ($s as Set<string>).has(c.id))
	);
	return {
		connectors,
		connectorsLoaded: writable(true),
		connectorsFailed: writable(false),
		selectedConnectorIds,
		enabledConnectors,
		enabledConnectorsCount: derived(enabledConnectors, ($e) => ($e as unknown[]).length),
		totalEnabledMcpCount: derived(enabledConnectors, () => 0),
		refreshConnectors: vi.fn(async () => {}),
		toggleConnector: vi.fn(),
		disableAllConnectors: vi.fn(),
		selectConnector: vi.fn(),
		migrateCustomServers: vi.fn(async () => 0),
		addConnector: vi.fn(async () => ({})),
	};
});

beforeEach(() => {
	sidePane.reset();
	vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
});
afterEach(() => {
	vi.unstubAllGlobals();
	sidePane.reset();
});

const model = {
	id: "m",
	name: "M",
	providers: [],
} as never;

async function mountWithFailedText(text: string | null, modelGoneMessage: string | null = null) {
	await (browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(
		1280,
		800
	);
	return renderWithApp(
		ChatWindow,
		{
			messages: [],
			models: [model],
			currentModel: model,
			conversationTitle: "T",
			sendFailedText: text,
			modelGoneMessage,
		},
		{
			page: {
				route: { id: "/conversation/[id]" },
				params: { id: "conv-failed-send" },
				data: {},
			},
			context: new Map<unknown, unknown>([
				["settings", writable({ directPaste: false })],
				[CONVERSATIONS_CONTEXT_KEY, { list: [] }],
			]),
		}
	);
}

describe("a failed fresh send", () => {
	it("puts its text back in the composer for editing", async () => {
		const screen = await mountWithFailedText("rewrite me");
		const box = screen.container.querySelector("textarea");
		if (!box) throw new Error("no composer textarea");
		await expect.element(box).toHaveValue("rewrite me");
		screen.unmount();
	});
});

describe("a send refused because the model is gone (410)", () => {
	it("shows the server's message and a way to choose another model", async () => {
		const screen = await mountWithFailedText("rewrite me", "Model not available anymore");
		const notice = screen.container.querySelector('[data-testid="model-gone"]');
		if (!notice) throw new Error("no model-gone notice");
		expect(notice.textContent).toContain("Model not available anymore");
		const button = notice.querySelector("button");
		if (!button) throw new Error("no switch button");
		expect(button.textContent).toContain("Choose another model");
		(button as HTMLElement).click();
		await vi.waitFor(() => {
			if (!document.querySelector('[role="dialog"]')) throw new Error("picker not open");
		});
		screen.unmount();
	});

	it("shows nothing when the send was not refused that way", async () => {
		const screen = await mountWithFailedText("rewrite me");
		expect(screen.container.querySelector('[data-testid="model-gone"]')).toBeNull();
		screen.unmount();
	});
});

describe("a chat whose model was removed", () => {
	it("says so once and offers to change the model", async () => {
		await (
			browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }
		).viewport(1280, 800);
		localStorage.removeItem("cerea:model-retired-seen:conv-retired");
		const screen = renderWithApp(
			ChatWindow,
			{
				messages: [],
				models: [model],
				currentModel: model,
				chatModelId: "mistral-small-2503",
				conversationTitle: "T",
			},
			{
				page: {
					route: { id: "/conversation/[id]" },
					params: { id: "conv-retired" },
					data: {},
				},
				context: new Map<unknown, unknown>([
					["settings", writable({ directPaste: false })],
					[CONVERSATIONS_CONTEXT_KEY, { list: [] }],
				]),
			}
		);
		const notice = screen.container.querySelector('[data-testid="model-retired"]');
		if (!notice) throw new Error("no retired-model notice");
		expect(notice.textContent).toContain("no longer available");
		expect(notice.textContent).toContain("Change model");
		expect(notice.textContent).not.toContain("mistral-small-2503");
		const dismiss = notice.querySelector('button[aria-label="Dismiss"]') as HTMLElement;
		dismiss.click();
		await new Promise((r) => setTimeout(r, 0));
		expect(screen.container.querySelector('[data-testid="model-retired"]')).toBeNull();
		expect(localStorage.getItem("cerea:model-retired-seen:conv-retired")).toBe("1");
		screen.unmount();
	});
});

describe("the desktop chat header", () => {
	it("shows the chat title, after the project crumb when there is one", async () => {
		await (
			browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }
		).viewport(1440, 900);
		const screen = renderWithApp(
			ChatWindow,
			{
				messages: [],
				models: [model],
				currentModel: model,
				conversationTitle: "Incident response onboarding",
				projectId: "p1",
				projectName: "Q4 launch",
			},
			{
				page: {
					route: { id: "/conversation/[id]" },
					params: { id: "conv-header" },
					data: {},
				},
				context: new Map<unknown, unknown>([
					["settings", writable({ directPaste: false })],
					[CONVERSATIONS_CONTEXT_KEY, { list: [] }],
				]),
			}
		);
		const title = screen.container.querySelector('[data-testid="chat-header-title"]');
		expect(title?.textContent).toContain("Incident response onboarding");
		expect(screen.container.querySelector('[data-testid="project-back"]')?.textContent).toContain(
			"Q4 launch"
		);
		// The row spans the column and the files button sits at its right edge: the row itself
		// must not take clicks (it did, and the button could not be pressed), only the link does.
		const row = screen.container.querySelector('[data-testid="chat-header-row"]') as HTMLElement;
		expect(getComputedStyle(row).pointerEvents).toBe("none");
		const back = screen.container.querySelector('[data-testid="project-back"]') as HTMLElement;
		expect(getComputedStyle(back).pointerEvents).toBe("auto");
		screen.unmount();
	});
});
