import HomePage from "./+page.svelte";
import { renderWithApp, appNavigation } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { get, writable } from "svelte/store";
import { error } from "#lib/stores/errors.ts";
import { takePendingConversation } from "#lib/utils/pendingConversation.ts";
import { m } from "#lib/paraglide/messages.js";
import { page as browserPage } from "vitest/browser";
import {
	newConversationsStore,
	CONVERSATIONS_CONTEXT_KEY,
} from "#lib/stores/conversations.svelte.ts";

/**
 * The new-chat page: what it does with the create answer of the public API, and with a refusal.
 */
// Same mocks as ChatWindowSendFailed.svelte.test.ts: ChatWindow reaches the MCP stores,
// which read `$env/dynamic/public` and kick off a module-scope
// `refreshMcpServers()` fetch on import; the client project runs in a real
// browser where no SvelteKit env or API exists.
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

const at = "2026-12-01T10:00:00.000Z";
const created = {
	id: "new1",
	title: "New Chat",
	model: "m",
	projectId: null,
	knowledgeBases: [],
	createdAt: at,
	updatedAt: at,
	messages: [
		{
			id: "root",
			role: "system",
			children: [],
			createdAt: at,
			updatedAt: at,
			parts: [{ type: "text", id: "p0", text: "Be kind.", complete: true }],
		},
	],
	replaced: ["old1", "old2"],
};
let answer: () => Response;

beforeEach(() => {
	answer = () => Response.json(created, { status: 201 });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).endsWith("/api/v3/conversations")) return answer();
			return new Response("{}", { status: 200 });
		})
	);
});
afterEach(() => vi.unstubAllGlobals());

const store = newConversationsStore();

async function send(text: string) {
	await (browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(
		1280,
		800
	);
	const screen = await renderWithApp(
		HomePage,
		{ data: { models: [model], oldModels: [], codeAgentsEnabled: false } } as never,
		{
			page: { route: { id: "/" }, data: {} },
			context: new Map<unknown, unknown>([
				["settings", writable({ directPaste: false, activeModel: "m" })],
				[CONVERSATIONS_CONTEXT_KEY, store],
			]),
		}
	);
	const box = screen.container.querySelector("textarea") as HTMLTextAreaElement;
	box.focus();
	box.value = text;
	box.dispatchEvent(new Event("input", { bubbles: true }));
	box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
	return { screen, box };
}

describe("the new-chat page", () => {
	beforeEach(() => store.init([]));

	it("drops the failed chats the server replaced, and hands the new chat to its page", async () => {
		store.prepend({ id: "old1", title: "Hello", model: "m", updatedAt: new Date() });
		store.prepend({ id: "old2", title: "Hello", model: "m", updatedAt: new Date() });
		store.prepend({ id: "keep", title: "Other", model: "m", updatedAt: new Date() });
		const { screen } = await send("Hello again");
		await vi.waitFor(() => expect(appNavigation().goto).toHaveBeenCalled());
		expect(store.list.map((c) => c.id)).toEqual(["new1", "keep"]);
		expect(takePendingConversation("new1")).toEqual({
			id: "new1",
			title: "New Chat",
			model: "m",
			modelId: "m",
			rootMessageId: "root",
			preprompt: "Be kind.",
			updatedAt: new Date(at),
			messages: [
				{
					id: "root",
					from: "system",
					content: "Be kind.",
					createdAt: new Date(at),
					updatedAt: new Date(at),
					children: [],
					ancestors: [],
				},
			],
		});
		screen.unmount();
	});

	it.each([
		[409, "limit_reached", "You have reached the maximum number of chats.", undefined],
		[401, "unauthenticated", "Sign in to continue.", m["app.errors.auth_only"]()],
		[500, "internal", "Something went wrong.", m["app.errors.default"]()],
	])("keeps the draft and says why after a %i", async (status, code, detail, shown) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		error.set(undefined);
		answer = () => Response.json({ code, detail }, { status });
		const { screen, box } = await send("Hello again");
		await vi.waitFor(() => expect(get(error)).toBe(shown ?? detail));
		await vi.waitFor(() => expect(box.value).toBe("Hello again"));
		screen.unmount();
		vi.mocked(console.error).mockRestore();
	});
});
