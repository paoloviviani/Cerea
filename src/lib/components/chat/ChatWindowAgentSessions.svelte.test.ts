import ChatWindow from "./ChatWindow.svelte";
import { renderWithApp, unmountRendered } from "../__tests__/renderWithApp";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writable } from "svelte/store";
import { page as browserPage } from "vitest/browser";
import { CONVERSATIONS_CONTEXT_KEY } from "#lib/stores/conversations.svelte.ts";
import { sidePane } from "#lib/stores/sidePane.svelte.ts";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { codeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { cancelReveal, requestReveal, revealAsk } from "#lib/stores/revealAsk.svelte.ts";
import { clearPending } from "#lib/stores/codeNeedsYou.svelte.ts";
import { clearCodePanelCache, codeTreeCache } from "#lib/stores/codeTreeCache.svelte.ts";
import NeedsYouShell from "#lib/components/code/NeedsYouShell.svelte";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { sessionChats } from "#lib/stores/codeSessionChats.svelte.ts";
import { isAnsweredInPanel, refreshCodeAsks, watchCodeAsks } from "#lib/stores/codeAsks.svelte.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import { resetAppResume } from "#lib/utils/appResume.ts";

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

const fake = vi.hoisted(() => ({
	calls: [] as unknown[][],
	pending: [] as unknown[],
	questions: [] as unknown[],
	lists: 0,
	streams: [] as string[],
	/** Streams end at once, as after the last failed reconnect. */
	dead: false,
	/** The history is still on its way: no `historyDone` yet. */
	connecting: false,
	/** Sessions beyond the two the computer always has. */
	more: [] as unknown[],
	/** A held read answers with what was pending when it started. */
	hold: null as Promise<void> | null,
}));
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	loadCodeStatus: async () => undefined,
	listDevices: async () => ({
		devices: [{ id: "d1", name: "Box", status: "paired", online: true }],
	}),
	listWorkspaces: async () => ({ workspaces: [{ id: "w1", name: "repo", path: "/repo" }] }),
	listAgents: async () => ({
		agents: [
			...["a1", "a2"].map((id) => ({
				id,
				workspaceId: "w1",
				title: id === "a1" ? "Mine" : "Second",
				state: "idle",
				provider: "p",
			})),
			...fake.more,
		],
	}),
	listPendingApprovals: async () => {
		fake.lists += 1;
		const found = {
			permissions: structuredClone(fake.pending),
			questions: structuredClone(fake.questions),
		};
		await fake.hold;
		return found;
	},
	respondPermission: async (...args: unknown[]) => {
		fake.calls.push(args);
		fake.pending = fake.pending.filter(
			(p) => (p as { request: { id: string } }).request.id !== args[2]
		);
		return { ok: true };
	},
	respondQuestion: async (...args: unknown[]) => {
		fake.calls.push(args);
		fake.questions = [];
		return { ok: true };
	},
	getAgent: async () => ({
		agent: { id: "a1", workspaceId: "w1", title: "Mine", state: "idle", permissionMode: "ask" },
		cwd: "/repo",
	}),
	listProviderModes: async () => ({ modes: [] }),
	listProviderModels: async () => ({ models: [] }),
	listSubagents: async () => ({ subagents: [] }),
	getPermissionRules: async () => ({ rules: [], savedApprovals: [] }),
	getAutoApproval: async () => null,
}));
vi.mock("#lib/codeAgentStream.ts", () => ({
	agentStreamUrl: () => "",
	async *codeAgentStream(_d: string, a: string, signal: AbortSignal) {
		fake.streams.push(a);
		if (fake.dead) return;
		if (!fake.connecting) {
			type Pending = { sessionId: string; rootId?: string; request: { id: string } };
			for (const p of [...fake.pending, ...fake.questions] as Pending[]) {
				if (p.sessionId !== a && p.rootId !== a) continue;
				yield {
					type: MessageUpdateType.Elicitation,
					subtype: "request",
					request: {
						elicitationId: p.request.id,
						serverName: "agent",
						mode: "form",
						message: "",
						fields: [],
					},
				};
			}
			yield { type: "historyDone" };
		}
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
	},
}));

const ask = (sessionId: string, id: string, title: string) => ({
	sessionId,
	workspaceId: "w1",
	sessionTitle: title,
	request: {
		id,
		sessionId,
		tool: "bash",
		title: "Run it",
		patterns: [],
		metadata: {},
		always: [],
	},
});

beforeEach(async () => {
	fake.dead = false;
	fake.connecting = false;
	fake.hold = null;
	resetAppResume();
	await browserPage.viewport(1200, 800);
	sidePane.reset();
	resetCodeReauth();
	clearPending();
	clearCodePanelCache();
	localStorage.clear();
	fake.calls = [];
	fake.streams = [];
	fake.lists = 0;
	fake.questions = [];
	fake.more = [];
	cancelReveal();
	fake.pending = [ask("a1", "p1", "Mine"), ask("other", "p2", "Someone else's")];
	codeDeviceList.devices = [
		{ id: "d1", name: "Box", status: "paired", online: true },
	] as typeof codeDeviceList.devices;
	codeDeviceList.loading = false;
	codeReauth.checked = true;
	vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
});
afterEach(async () => {
	await unmountRendered();
	vi.unstubAllGlobals();
	sidePane.reset();
	document.body.innerHTML = "";
});

const model = { id: "m", name: "M", providers: [] } as never;
const sessionUpdate = (action = "started", sessionId = "a1", title = "Mine") => ({
	type: MessageUpdateType.AgentSession,
	action,
	deviceId: "d1",
	workspaceId: "w1",
	sessionId,
	title,
	labels: { device: "Box", workspace: "repo" },
});

function mount(updates: unknown[], codeAgentsEnabled = true) {
	return renderWithApp(
		ChatWindow,
		{
			messages: [
				{ id: "u", from: "user", content: "go", children: ["m1"] },
				{ id: "m1", from: "assistant", content: "ok", ancestors: ["u"], updates },
			] as never,
			models: [model],
			currentModel: model,
			conversationTitle: "T",
		},
		{
			page: {
				route: { id: "/conversation/[id]" },
				params: { id: "conv-sessions" },
				data: { codeAgentsEnabled },
			},
			context: new Map<unknown, unknown>([
				["settings", writable({ directPaste: false })],
				[CONVERSATIONS_CONTEXT_KEY, { list: [] }],
			]),
		}
	);
}

const q = (testid: string) => [...document.body.querySelectorAll(`[data-testid="${testid}"]`)];
const cards = () => q("agent-session-card") as HTMLElement[];
const line = () => q("agent-needs-line")[0] as HTMLElement | undefined;
const buttons = (root: ParentNode, name: string) =>
	[...root.querySelectorAll("button")].filter((b) => b.textContent?.trim() === name);
// The DOM click: in this bare mount the column's layers sit over one another (the e2e spec
// clicks for real).
const click = (el: Element | undefined) => (el as HTMLElement).click();

describe("a chat's waiting sessions", () => {
	it("answers on the newest card of the session only, and clears everywhere", async () => {
		await mount([sessionUpdate("started"), sessionUpdate("prompted")]);
		await vi.waitFor(() => expect(cards()).toHaveLength(2));
		await vi.waitFor(() => expect(buttons(cards()[1], "Allow once")).toHaveLength(1));
		expect(buttons(cards()[0], "Allow once")).toHaveLength(0);
		// No pinned card: one line above the box, one request's buttons on the page.
		expect(q("needs-you-pinned")).toHaveLength(0);
		expect(buttons(document.body, "Allow once")).toHaveLength(1);
		expect(line()?.textContent).toContain("Mine needs you");
		const form = document.body.querySelector("form") as Node;
		expect(line()?.compareDocumentPosition(form)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(line()?.getBoundingClientRect().height).toBeLessThanOrEqual(36);

		click(buttons(cards()[1], "Allow once")[0]);
		await vi.waitFor(() => expect(fake.calls).toEqual([["d1", "a1", "p1", "once"]]));
		await vi.waitFor(() => expect(line()).toBeUndefined());
		expect(buttons(document.body, "Allow once")).toHaveLength(0);
	});

	it.each(["approval", "question"])(
		"keeps the jump arrows off the buttons of a session's %s on a phone",
		async (kind) => {
			await browserPage.viewport(360, 640);
			if (kind === "question") {
				fake.pending = [];
				fake.questions = [
					{
						sessionId: "a1",
						workspaceId: "w1",
						sessionTitle: "Mine",
						request: {
							id: "q1",
							sessionId: "a1",
							questions: [
								{
									question: "Which?",
									header: "Pick",
									options: [{ label: "One", description: "" }],
								},
							],
						},
					},
				];
			}
			const screen = await mount([sessionUpdate()]);
			screen.container.style.cssText = "display: flex; flex-direction: column; height: 640px";
			const name = kind === "question" ? "Skip" : "Allow once";
			await vi.waitFor(() => expect(buttons(cards()[0], name)).toHaveLength(1));
			const above = document.createElement("div");
			above.style.height = "900px";
			const below = above.cloneNode() as HTMLElement;
			const message = cards()[0].closest("[data-message-id]") as HTMLElement;
			message.before(above);
			message.after(below);
			const scroller = cards()[0].closest(".chat-scroller") as HTMLElement;
			const arrows = () =>
				[...document.body.querySelectorAll<HTMLElement>("button")].filter((b) =>
					/^Scroll/i.test(b.getAttribute("aria-label") ?? "")
				);
			const drawn = () => arrows().filter((b) => b.getClientRects().length > 0).length;
			// The view follows the added height first, and only then does the user scroll away.
			await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(900));
			scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
			scroller.scrollTop = 0;
			await vi.waitFor(() => expect(drawn()).toBeGreaterThan(0));
			buttons(cards()[0], name)[0].scrollIntoView({ block: "center" });
			await vi.waitFor(() => {
				expect(arrows().length).toBeGreaterThan(0);
				expect(drawn()).toBe(0);
			});
		}
	);

	it("answers a subagent's question on its parent's card, through the parent", async () => {
		fake.pending = [];
		fake.questions = [
			{
				sessionId: "child",
				rootId: "a1",
				workspaceId: "w1",
				sessionTitle: "Helper",
				request: {
					id: "que-1",
					sessionId: "child",
					questions: [{ question: "Which one?", header: "Pick", options: [{ label: "Left" }] }],
				},
			},
		];
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(cards()[0]?.textContent).toContain("Which one?"));
		const card = cards()[0];
		click([...card.querySelectorAll("button, label")].find((b) => b.textContent?.includes("Left")));
		await vi.waitFor(() => {
			click(buttons(card, "Submit")[0] ?? buttons(card, "Send")[0]);
			expect(fake.calls[0]).toEqual(["d1", "a1", "que-1", "accept", [["Left"]], "child"]);
		});
		await vi.waitFor(() => expect(line()).toBeUndefined());
	});

	it("counts several waiting sessions on one line, with one poller and one tail each", async () => {
		fake.pending = [ask("a1", "p1", "Mine"), ask("a2", "p3", "Second")];
		await mount([sessionUpdate(), sessionUpdate("started", "a2", "Second")]);
		await vi.waitFor(() => expect(line()?.textContent).toContain("2 sessions need you"));
		expect(q("agent-needs-line")).toHaveLength(1);
		await vi.waitFor(() => expect(buttons(document.body, "Allow once")).toHaveLength(2));
		expect([...fake.streams].sort()).toEqual(["a1", "a2"]);
		expect(fake.lists).toBeLessThanOrEqual(2);
	});

	it("takes those asks out of the app-wide bar, which keeps the rest", async () => {
		await renderWithApp(
			NeedsYouShell,
			{ enabled: true },
			{ page: { route: { id: "/" }, data: {} } }
		);
		const bar = () => q("needs-you-inbox")[0]?.textContent ?? "";
		await vi.waitFor(() => expect(bar()).toContain("2 waiting for you"));
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(bar()).toContain("1 waiting for you"));
	});

	it("opens the session in the side panel, where alone it is then answered", async () => {
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(line()).toBeDefined());
		click(buttons(line() as HTMLElement, "Answer")[0]);
		await vi.waitFor(() => expect(q("agent-session-pane")).toHaveLength(1));
		expect(sidePane.view).toBe("agentSession");
		expect(q("agent-session-in-panel")).toHaveLength(1);
		expect(buttons(cards()[0], "Allow once")).toHaveLength(0);
		expect(line()).toBeUndefined();
		// The embedded agent view: its composer, no panels of its own, and the pane stays.
		const pane = q("agent-session-pane")[0];
		await vi.waitFor(() => expect(pane.querySelector("textarea")).not.toBeNull());
		expect(pane.querySelector('[data-testid="panels-button"]')).toBeNull();
		expect(buttons(pane, "Changes")).toHaveLength(0);
		expect(sidePane.open).toBe(true);
		// Its message box is its own: the chat's draft is not in it.
		const chatBox = document.body.querySelector("form textarea") as HTMLTextAreaElement;
		chatBox.value = "for the chat";
		chatBox.dispatchEvent(new Event("input", { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((pane.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");

		sidePane.close();
		await vi.waitFor(() => expect(buttons(cards()[0], "Allow once")).toHaveLength(1));
	});

	it("says why when the session is no longer on the computer", async () => {
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(cards()).toHaveLength(1));
		sidePane.openAgentSession({
			deviceId: "d1",
			workspaceId: "w1",
			sessionId: "nope",
			title: "Gone",
		});
		await vi.waitFor(() =>
			expect(q("agent-session-pane-note")[0]?.textContent).toContain("no longer on this computer")
		);
	});

	it("shows the sign-in card in the pane when the sign-in is stale", async () => {
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(cards()).toHaveLength(1));
		sidePane.openAgentSession({ deviceId: "d1", workspaceId: "w1", sessionId: "a1", title: "x" });
		codeReauth.required = true;
		await vi.waitFor(() => expect(q("agent-session-pane")[0]?.textContent).toContain("Sign in"));
		expect(q("agent-session-pane")[0].querySelector("textarea")).toBeNull();
	});

	it("offers nothing without agent access", async () => {
		await mount([sessionUpdate()], false);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(line()).toBeUndefined();
		expect(q("agent-session-follow")).toHaveLength(0);
		expect(buttons(document.body, "Allow once")).toHaveLength(0);
		expect(fake.lists).toBe(0);
	});

	const appBar = () => q("needs-you-inbox")[0]?.textContent ?? "";
	const shell = () =>
		renderWithApp(NeedsYouShell, { enabled: true }, { page: { route: { id: "/" }, data: {} } });
	const paneOn = (sessionId: string, title = "") =>
		sidePane.openAgentSession({ deviceId: "d1", workspaceId: "w1", sessionId, title });

	it("keeps the card's buttons and the line while the panel is only connecting", async () => {
		fake.connecting = true;
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(line()).toBeDefined());
		paneOn("a1");
		await vi.waitFor(() => expect(fake.streams.length).toBeGreaterThan(0));
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(q("agent-session-in-panel")).toHaveLength(0);
		expect(buttons(cards()[0], "Allow once")).toHaveLength(1);
		expect(line()).toBeDefined();
	});

	it("answers in the panel only between historyDone and a reset or the stream's end", async () => {
		const request = (id: string) =>
			({
				type: MessageUpdateType.Elicitation,
				subtype: "request",
				request: { elicitationId: id },
			}) as unknown as AgentStreamUpdate;
		async function* frames(): AsyncGenerator<AgentStreamUpdate> {
			yield request("p1");
			yield { type: "historyDone" };
			yield { type: "reset" };
			yield { type: "historyDone" };
		}
		const stream = watchCodeAsks("d1", "s9", frames());
		const here = (id?: string) => isAnsweredInPanel("d1", "s9", id);
		await stream.next();
		expect(here()).toBe(false);
		await stream.next();
		expect([here(), here("p1"), here("p2")]).toEqual([true, true, false]);
		await stream.next();
		expect(here()).toBe(false);
		await stream.next();
		expect([here(), here("p1")]).toEqual([true, false]);
		await stream.next();
		expect(here()).toBe(false);
	});

	it("claims the followed session, also one that is none of the chat's, while it streams it", async () => {
		fake.pending = [ask("a1", "p1", "Mine"), ask("a2", "p2", "Second")];
		await shell();
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(appBar()).toContain("1 waiting for you"));
		paneOn("a2");
		await vi.waitFor(() => expect(q("needs-you-inbox")).toHaveLength(0));
		sidePane.close();
		await vi.waitFor(() => expect(appBar()).toContain("1 waiting for you"));
	});

	it("claims a subagent's ask of the followed session by its parent", async () => {
		fake.pending = [{ ...ask("child", "p4", "Helper"), rootId: "a2" }];
		await shell();
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(appBar()).toContain("1 waiting for you"));
		paneOn("a2");
		await vi.waitFor(() => expect(q("needs-you-inbox")).toHaveLength(0));
	});

	it("keeps the card's buttons while the panel's stream is gone, and takes it up again", async () => {
		fake.dead = true;
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(line()).toBeDefined());
		paneOn("a1");
		await vi.waitFor(() => expect(q("agent-session-pane")).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(buttons(cards()[0], "Allow once")).toHaveLength(1);
		expect(q("agent-session-in-panel")).toHaveLength(0);
		expect(line()).toBeDefined();

		fake.dead = false;
		window.dispatchEvent(new Event("online"));
		await vi.waitFor(() => expect(q("agent-session-in-panel")).toHaveLength(1));
		expect(buttons(cards()[0], "Allow once")).toHaveLength(0);
		expect(line()).toBeUndefined();
	});

	it("always titles the pane, so it can be closed, and follows the session's name", async () => {
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(cards()).toHaveLength(1));
		// A session started with /new has no title yet.
		paneOn("a2", "");
		await vi.waitFor(() => expect(document.body.textContent).toContain("Second"));
		expect(document.body.querySelector('[aria-label="Close Agent session"]')).not.toBeNull();
		sidePane.close();
		paneOn("unlisted", "");
		await vi.waitFor(() =>
			expect(document.body.querySelector('[aria-label="Close Agent session"]')).not.toBeNull()
		);
	});

	it("closes the panel when Follow here is pressed again, and names Answer's session", async () => {
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(line()).toBeDefined());
		expect(buttons(line() as HTMLElement, "Answer")[0].getAttribute("aria-label")).toBe(
			"Answer Mine"
		);
		const follow = () => q("agent-session-follow")[0] as HTMLElement;
		click(follow());
		await vi.waitFor(() => expect(follow().textContent?.trim()).toBe("Close panel"));
		expect(follow().getAttribute("aria-label")).toBe("Close panel for Mine");
		click(follow());
		await vi.waitFor(() => expect(q("agent-session-pane")).toHaveLength(0));
		expect(follow().textContent?.trim()).toBe("Follow here");
	});

	it("does not bring back an ask from a read that started before the answer", async () => {
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(buttons(cards()[0], "Allow once")).toHaveLength(1));
		let release = () => {};
		fake.hold = new Promise<void>((resolve) => (release = resolve));
		const late = refreshCodeAsks();
		click(buttons(cards()[0], "Allow once")[0]);
		await vi.waitFor(() => expect(line()).toBeUndefined());
		release();
		await late;
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(line()).toBeUndefined();
		expect(buttons(document.body, "Allow once")).toHaveLength(0);
	});

	it("shows the permission steps as one menu button in the panel", async () => {
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(cards()).toHaveLength(1));
		paneOn("a1", "Mine");
		const step = () => q("agent-session-pane")[0]?.querySelector('[data-testid="permission-mode"]');
		await vi.waitFor(() => expect(step()?.tagName).toBe("BUTTON"));
		expect(step()?.textContent?.trim()).toBe("Ask");
		expect(step()?.getAttribute("aria-label")).toContain("Ask");
	});

	it("offers a session that one of the chat's sessions spawned", async () => {
		const kid = {
			id: "kid",
			workspaceId: "w1",
			title: "Helper",
			state: "waiting-permission",
			provider: "p",
			spawnedBy: { sessionId: "a1", title: "Mine" },
		};
		fake.more = [kid];
		fake.pending = [ask("kid", "p9", "Helper")];
		codeTreeCache.trees.d1 = { off: false, workspaces: [], agents: [kid as never] };
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(line()?.textContent).toContain("Helper needs you"));
		click(buttons(line() as HTMLElement, "Answer")[0]);
		await vi.waitFor(() => expect(sidePane.showsAgentSession("d1", "kid")).toBe(true));
	});

	const spawn = (id: string, by: string) => ({
		id,
		workspaceId: "w1",
		title: "Helper",
		state: "waiting-permission",
		provider: "p",
		spawnedBy: { sessionId: by, title: "Mine" },
	});

	it("takes a spawned session's ask out of the app-wide bar while the chat is open", async () => {
		const kid = spawn("kid", "a1");
		fake.more = [kid];
		fake.pending = [ask("kid", "p9", "Helper"), ask("other", "p2", "Someone else's")];
		codeTreeCache.trees.d1 = { off: false, workspaces: [], agents: [kid as never] };
		await shell();
		await vi.waitFor(() => expect(appBar()).toContain("2 waiting for you"));
		const chat = await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(line()?.textContent).toContain("Helper needs you"));
		await vi.waitFor(() => expect(appBar()).toContain("1 waiting for you"));
		await chat.unmount();
		await vi.waitFor(() => expect(appBar()).toContain("2 waiting for you"));
	});

	it("leaves a spawned session to the nearest chat linked to where it came from", async () => {
		// a1 (this chat) spawned a2, which another chat prompted; a2 spawned the one asking.
		const agents = [{ ...spawn("a2", "a1"), state: "idle" }, spawn("kid", "a2")];
		fake.more = agents;
		fake.pending = [ask("kid", "p9", "Helper")];
		codeTreeCache.trees.d1 = { off: false, workspaces: [], agents: agents as never };
		sessionChats.links = { "d1:a2": "another-chat" };
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(fake.lists).toBeGreaterThan(0));
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(line()).toBeUndefined();
		sessionChats.links = {};
		await vi.waitFor(() => expect(line()?.textContent).toContain("Helper needs you"));
	});

	it("offers a session the chat only sent a message to, but not what that one spawned", async () => {
		const kid = spawn("kid", "a1");
		fake.more = [kid];
		fake.pending = [ask("a1", "p1", "Mine"), ask("kid", "p9", "Helper")];
		codeTreeCache.trees.d1 = { off: false, workspaces: [], agents: [kid as never] };
		await mount([sessionUpdate("prompted")]);
		await vi.waitFor(() => expect(line()?.textContent).toContain("Mine needs you"));
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(line()?.textContent).not.toContain("2 sessions need you");
	});

	it("opens a session the chat started before one it only sent a message to", async () => {
		fake.pending = [ask("a2", "p2", "Theirs"), ask("a1", "p1", "Mine")];
		await mount([sessionUpdate("prompted", "a2", "Theirs"), sessionUpdate("started")]);
		await vi.waitFor(() => expect(line()?.textContent).toContain("2 sessions need you"));
		requestReveal("conv-sessions");
		await vi.waitFor(() => expect(sidePane.showsAgentSession("d1", "a1")).toBe(true));
	});

	it("drops a request to show a session the panel shows already, so closing it stays closed", async () => {
		await mount([sessionUpdate()]);
		await vi.waitFor(() => expect(line()).toBeDefined());
		click(buttons(line() as HTMLElement, "Answer")[0]);
		await vi.waitFor(() => expect(line()).toBeUndefined());
		requestReveal("conv-sessions");
		await vi.waitFor(() => expect(revealAsk.conversationId).toBeNull());
		sidePane.close();
		await vi.waitFor(() => expect(line()).toBeDefined());
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(sidePane.open).toBe(false);
	});
});
