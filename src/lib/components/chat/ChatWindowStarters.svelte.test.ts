import ChatWindow from "./ChatWindow.svelte";
import { renderWithApp } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage } from "@vitest/browser/context";
import { CONVERSATIONS_CONTEXT_KEY } from "$lib/stores/conversations.svelte";
import { sidePane } from "$lib/stores/sidePane.svelte";

// ChatWindow reaches the MCP stores, which read `$env/dynamic/public` and
// kick off a module-scope `refreshMcpServers()` fetch on import; the client
// project runs in a real browser where no SvelteKit env or API exists. The
// mock is hoisted above imports, so the real module — and its import-time
// network call — never load.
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
		initWithServers: vi.fn(),
		refreshMcpServers: vi.fn(async () => []),
		toggleServer: vi.fn(),
		disableAllServers: vi.fn(),
		updateServerStatus: vi.fn(),
		healthCheckServer: vi.fn(async () => ({ status: "unknown" })),
	};
});
// Same reason as mcpServers: mcpConnectors refreshes at module scope on import.
vi.mock("$lib/stores/mcpConnectors", async () => {
	const { writable, derived } = await import("svelte/store");
	const { vi } = await import("vitest");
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

const model = { id: "deepseek-r1", displayName: "DeepSeek-R1" } as never;

const setViewport = (w: number, h: number) =>
	(browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(w, h);

const mount = (starterSuggestionsEnabled: boolean | undefined) =>
	renderWithApp(
		ChatWindow,
		{ messages: [], models: [model], currentModel: model },
		{
			page: { route: { id: "/" }, params: {}, data: { starterSuggestionsEnabled } },
			context: new Map<unknown, unknown>([
				["settings", writable({ directPaste: false })],
				[CONVERSATIONS_CONTEXT_KEY, { list: [] }],
			]),
		}
	);

describe("starter suggestions on the new-chat screen", () => {
	it("shows the chips on a desktop when the administrator's switch is on", async () => {
		await setViewport(1280, 800);
		const screen = mount(true);
		await expect.element(screen.getByTestId("starters")).toBeVisible();
		screen.unmount();
	});

	it("shows nothing, and leaves no gap, on a desktop when the switch is off", async () => {
		await setViewport(1280, 800);
		const screen = mount(false);
		expect(await screen.getByTestId("starters").elements()).toHaveLength(0);
		screen.unmount();
	});

	it("never shows them on a phone, even with the switch on", async () => {
		await setViewport(390, 844);
		const screen = mount(true);
		expect(await screen.getByTestId("starters").elements()).toHaveLength(0);
		screen.unmount();
	});
});
