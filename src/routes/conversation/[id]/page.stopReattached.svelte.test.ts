import ConversationPage from "./+page.svelte";
import { renderWithApp, appNavigation, setPage } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import {
	newConversationsStore,
	CONVERSATIONS_CONTEXT_KEY,
} from "#lib/stores/conversations.svelte.ts";
import {
	ActiveGenerationsStore,
	ACTIVE_GENERATIONS_CONTEXT_KEY,
} from "#lib/stores/activeGenerations.svelte.ts";

/**
 * A page reloaded while a browser approval card waits follows the turn over the re-attach
 * stream. Stop closes that stream, so the card's end has to come from a refresh: without one
 * the card kept live buttons whose click ran nothing.
 */
vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));
vi.mock("#lib/stores/mcpServers.ts", async () => {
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
vi.mock("#lib/stores/mcpConnectors.ts", async () => {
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

const model = { id: "m", name: "M", displayName: "M", providers: [] } as never;
const t = new Date();

const request = {
	type: "elicitation",
	subtype: "request",
	toolUuid: "call-1",
	request: {
		elicitationId: "11111111-1111-4111-8111-111111111111",
		server: "browser_act",
		mode: "form",
		message: "Click Save",
		fields: [],
		toolApproval: { tool: "browser_act", args: {} },
		browse: { sentence: "Click Save", site: "example.com" },
	},
};
const stopped = {
	type: "elicitation",
	subtype: "resolved",
	elicitationId: "11111111-1111-4111-8111-111111111111",
	action: "cancel",
	resolution: "aborted",
};

const treeWith = (updates: unknown[], extra: Record<string, unknown> = {}) => [
	{
		id: "u0",
		from: "user",
		content: "save it",
		ancestors: [],
		children: ["a0"],
		createdAt: t,
		updatedAt: t,
	},
	{
		id: "a0",
		from: "assistant",
		content: "",
		generationId: "g0",
		ancestors: ["u0"],
		children: [],
		createdAt: t,
		updatedAt: t,
		updates,
		...extra,
	},
];
const running = { type: "turnState", state: "running", serverNow: t.getTime() };
const dataFor = (messages: unknown[]) => ({
	models: [model],
	oldModels: [],
	model: "m",
	title: "Chat",
	messages,
	rootMessageId: "u0",
	knowledgeBases: [],
	prunedArtifactVersions: [],
	turnState: null,
});

/** The re-attach stream: open and silent, as while a card waits. */
class SilentEventSource {
	addEventListener() {}
	close() {}
}

beforeEach(() => {
	vi.stubGlobal("EventSource", SilentEventSource);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response("{}", { status: 200 }))
	);
});
afterEach(() => vi.unstubAllGlobals());

describe("Stop on a reloaded page with a waiting approval", () => {
	it("refreshes after the stop, so the card closes", async () => {
		setPage({ params: { id: "c1" }, route: { id: "/conversation/[id]" }, data: {} });
		const store = newConversationsStore();
		store.prepend({ id: "c1", title: "Chat", model: "m", updatedAt: new Date() });
		const settings = writable({ directPaste: false, activeModel: "m" });
		const screen = await renderWithApp(
			ConversationPage,
			{ data: dataFor(treeWith([running, request])) } as never,
			{
				page: { params: { id: "c1" }, route: { id: "/conversation/[id]" }, data: {} },
				context: new Map<unknown, unknown>([
					["settings", settings],
					[CONVERSATIONS_CONTEXT_KEY, store],
					[ACTIVE_GENERATIONS_CONTEXT_KEY, new ActiveGenerationsStore()],
				]),
			}
		);
		appNavigation().invalidate.mockImplementation(async () => {
			await screen.rerender({
				data: dataFor(treeWith([running, request, stopped], { interrupted: true })),
			} as never);
		});
		const allow = () =>
			[...screen.container.querySelectorAll("button")].find((b) =>
				b.textContent?.includes("Allow this action")
			);
		await vi.waitFor(() => expect(allow()).toBeDefined());
		const stop = await vi.waitFor(() => {
			const button = screen.container.querySelector(".stop-generating-btn");
			if (!button) throw new Error("no stop button yet");
			return button as HTMLButtonElement;
		});
		stop.click();
		await vi.waitFor(() => expect(allow()).toBeUndefined(), { timeout: 8000 });
		await expect.element(screen.getByText("Cancelled with the response")).toBeInTheDocument();
		screen.unmount();
	});
});
