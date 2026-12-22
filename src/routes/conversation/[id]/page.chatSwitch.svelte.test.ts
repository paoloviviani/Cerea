import ConversationPage from "./+page.svelte";
import {
	renderWithApp,
	appNavigation,
	setPage,
	unmountRendered,
} from "#lib/components/__tests__/renderWithApp.ts";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import superjson from "superjson";
import { page as browserPage } from "vitest/browser";
import {
	newConversationsStore,
	CONVERSATIONS_CONTEXT_KEY,
} from "#lib/stores/conversations.svelte.ts";
import {
	ActiveGenerationsStore,
	ACTIVE_GENERATIONS_CONTEXT_KEY,
} from "#lib/stores/activeGenerations.svelte.ts";
import { PARENT_NOT_FOUND_MESSAGE } from "#lib/utils/sendRefusals.ts";
import { chatDraftKey, readComposerDraft } from "#lib/utils/composerDraft.ts";

/**
 * The page is reused between chats. What a send or a Stop started in one chat must stay with
 * that chat when the user moves on while it is still waiting.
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
const msg = (
	id: string,
	from: string,
	content: string,
	ancestors: string[],
	children: string[]
) => ({
	id,
	from,
	content,
	ancestors,
	children,
	createdAt: t,
	updatedAt: t,
	...(from === "assistant"
		? {
				updates: [
					{ type: "finalAnswer", text: content },
					{ type: "status", status: "finished" },
				],
			}
		: {}),
});
const dataFor = (chat: string) => ({
	models: [model],
	oldModels: [],
	model: "m",
	title: "Chat",
	messages: [
		msg(`${chat}-u0`, "user", "one", [], [`${chat}-a0`]),
		msg(`${chat}-a0`, "assistant", "first answer", [`${chat}-u0`], []),
	],
	rootMessageId: `${chat}-u0`,
	knowledgeBases: [],
	prunedArtifactVersions: [],
	turnState: null,
});

const line = (update: unknown) => new TextEncoder().encode(JSON.stringify(update) + "\n");
const jsonl = (body: ReadableStream<Uint8Array>) =>
	new Response(body, { headers: { "Content-Type": "application/jsonl" } });
const finished = (text: string) =>
	jsonl(
		new ReadableStream({
			start(controller) {
				controller.enqueue(line({ type: "stream", token: text }));
				controller.enqueue(line({ type: "finalAnswer", text, interrupted: false }));
				controller.enqueue(line({ type: "status", status: "finished" }));
				controller.close();
			},
		})
	);
/** A reply that stays open until the page aborts it. */
const running = () =>
	jsonl(
		new ReadableStream({
			start: (controller) => controller.enqueue(line({ type: "stream", token: "partial" })),
		})
	);

/** The route's parameters, reactive as the app's are. */
const route = $state({ id: "c1" });
let posts: { chat: string; inputs?: string }[];
let stops: string[];
let polls: number;
let respond: () => Response;
let stopAnswer: () => Response;
/** What a poll of the conversation finds: a turn that never settles keeps the poll going. */
let settled: boolean;

beforeEach(() => {
	localStorage.clear();
	route.id = "c1";
	posts = [];
	stops = [];
	polls = 0;
	settled = true;
	respond = () => finished("ok");
	stopAnswer = () => new Response("{}", { status: 200 });
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const stop = url.match(/\/conversation\/(\w+)\/stop-generating$/);
			if (stop) {
				stops.push(stop[1]);
				return stopAnswer();
			}
			if (url.endsWith("/conversations/c1")) {
				polls++;
				const tree = dataFor("c1").messages;
				if (!settled) Object.assign(tree[1], { updates: [], generationId: "g" });
				return new Response(superjson.stringify({ messages: tree }), { status: 200 });
			}
			const chat = url.match(/\/conversation\/(\w+)$/)?.[1];
			if (chat && init?.method === "POST") {
				const post = JSON.parse(String((init.body as FormData).get("data"))) as {
					inputs?: string;
				};
				posts.push({ chat, inputs: post.inputs });
				return respond();
			}
			return new Response("{}", { status: 200 });
		})
	);
});
afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
});

async function mount() {
	await (browserPage as unknown as { viewport: (w: number, h: number) => Promise<void> }).viewport(
		1280,
		800
	);
	const overrides = { params: route, route: { id: "/conversation/[id]" }, data: {} };
	setPage(overrides);
	const store = newConversationsStore();
	for (const id of ["c1", "c2"])
		store.prepend({ id, title: id, model: "m", updatedAt: new Date() });
	const screen = await renderWithApp(ConversationPage, { data: dataFor("c1") } as never, {
		page: overrides,
		context: new Map<unknown, unknown>([
			["settings", writable({ directPaste: false, activeModel: "m", streamingMode: "raw" })],
			[CONVERSATIONS_CONTEXT_KEY, store],
			[ACTIVE_GENERATIONS_CONTEXT_KEY, new ActiveGenerationsStore()],
		]),
	});
	const box = () => screen.container.querySelector("textarea") as HTMLTextAreaElement;
	const type = (text: string) => {
		box().focus();
		box().value = text;
		box().dispatchEvent(new Event("input", { bubbles: true }));
		box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
	};
	/** A click on another chat: the route changes and its data replaces the old one. */
	const switchTo = (chat: string) => {
		for (const [leave] of appNavigation().beforeNavigate.mock.calls as unknown as [
			(navigation: { type: string }) => void,
		][])
			leave({ type: "link" });
		route.id = chat;
		void screen.rerender({ data: dataFor(chat) } as never);
	};
	const stop = async () => {
		const button = await vi.waitFor(() => {
			const found = screen.container.querySelector(".stop-generating-btn");
			if (!found) throw new Error("no stop button");
			return found as HTMLButtonElement;
		});
		button.click();
	};
	return { screen, box, type, switchTo, stop };
}

/** Holds the post-turn refresh until the returned function is called. */
function holdRefresh() {
	let release: () => void = () => {};
	appNavigation().invalidate.mockImplementation(
		() => new Promise<undefined>((resolve) => (release = () => resolve(undefined)))
	);
	return () => release();
}

const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a send that is still waiting when the user opens another chat", () => {
	it("is not posted there, and stays as its own chat's draft", async () => {
		const { type, switchTo, box } = await mount();
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		type("three");
		await settle();
		switchTo("c2");
		release();
		await settle(300);
		expect(posts).toEqual([{ chat: "c1", inputs: "two" }]);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("three");
		expect(readComposerDraft(chatDraftKey("c2"))).toBeNull();
		expect(box().value).toBe("");
	});

	it("does not hold back a send in the other chat", async () => {
		const { type, switchTo } = await mount();
		holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		switchTo("c2");
		await settle();
		type("over here");
		// Well inside the five seconds a send waits for its own chat.
		await vi.waitFor(() => expect(posts).toContainEqual({ chat: "c2", inputs: "over here" }), {
			timeout: 2000,
		});
	});

	it("left while its files are still being read, is not posted", async () => {
		const { type, switchTo } = await mount();
		type("two");
		switchTo("c2");
		await settle(300);
		expect(posts).toEqual([]);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("two");
	});

	it("refused for a stale parent, is not re-sent in the other chat", async () => {
		const { type, switchTo } = await mount();
		respond = () => Response.json({ message: PARENT_NOT_FOUND_MESSAGE }, { status: 409 });
		const release = holdRefresh();
		type("two");
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		switchTo("c2");
		release();
		await settle(300);
		expect(posts).toEqual([{ chat: "c1", inputs: "two" }]);
		expect(readComposerDraft(chatDraftKey("c1"))).toBe("two");
	});
});

describe("a Stop still under way when the user opens another chat", () => {
	it("is retried on the chat it was pressed in", async () => {
		const { type, switchTo, stop } = await mount();
		respond = running;
		let failures = 1;
		stopAnswer = () => new Response("{}", { status: failures-- > 0 ? 500 : 200 });
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();
		await vi.waitFor(() => expect(stops).toHaveLength(1));
		switchTo("c2");
		await vi.waitFor(() => expect(stops).toHaveLength(2), { timeout: 3000 });
		expect(stops).toEqual(["c1", "c1"]);
	});

	it("stops polling its chat", async () => {
		const { type, switchTo, stop } = await mount();
		respond = running;
		settled = false;
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();
		await vi.waitFor(() => expect(polls).toBeGreaterThan(0));
		switchTo("c2");
		await settle(100);
		const then = polls;
		// Longer than two polling intervals.
		await settle(1000);
		expect(polls).toBe(then);
	});
});

describe("a Stop that never reaches the server", () => {
	it("gives the Stop button back and refreshes the chat", async () => {
		const { screen, type, stop } = await mount();
		respond = running;
		stopAnswer = () => new Response("{}", { status: 500 });
		type("two");
		await vi.waitFor(() => expect(posts).toHaveLength(1));
		await stop();
		await vi.waitFor(() => expect(stops).toHaveLength(4), { timeout: 8000 });
		await vi.waitFor(() =>
			expect(screen.container.querySelector(".stop-generating-btn")).not.toBeNull()
		);
		await vi.waitFor(() => expect(appNavigation().invalidate).toHaveBeenCalled());
		// The turn was never settled, so nothing waited for it to be.
		expect(polls).toBe(0);
	});
});
