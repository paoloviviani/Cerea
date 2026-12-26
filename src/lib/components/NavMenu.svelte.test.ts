import NavMenu from "./NavMenu.svelte";
import {
	CONVERSATIONS_CONTEXT_KEY,
	newConversationsStore,
} from "#lib/stores/conversations.svelte.ts";
import { chatListBody } from "./__tests__/chatList.ts";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { page as browserPage, userEvent } from "vitest/browser";
import { meResponse } from "#lib/code/__tests__/me.ts";
import { codeReauth, resetCodeReauth, flagCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import { clearCodePanelCache } from "#lib/stores/codeTreeCache.svelte.ts";
import { computersBranch } from "#lib/stores/codeComputers.svelte.ts";
import { clearPending } from "#lib/stores/codeNeedsYou.svelte.ts";
import { chatDrag } from "#lib/stores/chatDrag.svelte.ts";
import { ACTIVE_GENERATIONS_CONTEXT_KEY } from "#lib/stores/activeGenerations.svelte.ts";

// NavMenu mounts the sidebar tree, whose project rows read the
// connector stores: those read a deployment name off the environment at
// module scope, and the bare name is all a test needs (same mock as the
// ConnectorsSection suite).
vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

const listDevices = vi.hoisted(() => vi.fn());
const listAgents = vi.hoisted(() => vi.fn());
const listSessionChats = vi.hoisted(() => vi.fn());
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listDevices,
	listAgents,
	listSessionChats,
	listWorkspaces: vi.fn(async () => ({ workspaces: [] })),
	// Never answered: a test sets the attention count itself, which a read would overwrite.
	listSchedules: () => new Promise(() => {}),
}));

/**
 * The sidebar's rows and foot: All chats, Tools and Resources are rows on top,
 * Projects and Computers the branches under them; the footer names the person,
 * and its menu holds Settings, Admin, the theme switch and the sign-out form. Models, Knowledge and MCP Servers
 * are no longer rows here at all.
 */
describe("NavMenu's foot", () => {
	let host: HTMLElement;

	beforeEach(() => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ items: [], nextCursor: null }))
		);
		host = document.createElement("div");
		host.id = "app";
		document.body.appendChild(host);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		host.remove();
	});

	function mount(
		user: object | null,
		gatewayIsAdmin = false,
		data: Record<string, unknown> = {},
		url?: URL
	) {
		return renderWithApp(NavMenu, { conversations: [], user, gatewayIsAdmin } as never, {
			page: { data: { models: [], ...data }, ...(url ? { url } : {}) },
			baseElement: host,
		});
	}

	it("has one Tools row, above Resources, for signed-in users: it opens Schedules when scheduled actions are on, else the Tools page", async () => {
		await mount({ username: "ada" }, false, { chatSchedulesEnabled: true });
		const row = host.querySelector('[data-testid="tools-link"]');
		expect(row?.getAttribute("href")).toBe("/tools/schedules");
		// Between All chats and Resources.
		const links = [...host.querySelectorAll("a")];
		const rowIndex = links.findIndex((a) => a === row);
		const chats = links.findIndex((a) => a.getAttribute("href") === "/chats");
		const workspace = links.findIndex((a) => a.getAttribute("href") === "/resources");
		expect(rowIndex).toBeGreaterThan(chats);
		expect(rowIndex).toBeLessThan(workspace);
		expect(host.querySelectorAll('a[href^="/tools/schedules"]')).toHaveLength(1);
		host.innerHTML = "";
		await mount({ username: "ada" }, false, { chatSchedulesEnabled: false });
		expect(host.querySelector('[data-testid="tools-link"]')?.getAttribute("href")).toBe("/tools");
		expect(host.querySelector('[data-testid="tools-link"]')?.textContent).toContain("Tools");
		host.innerHTML = "";
		await mount(null, false, { chatSchedulesEnabled: true });
		expect(host.querySelector('[data-testid="tools-link"]')).toBeNull();
		host.innerHTML = "";
		// Agent schedules alone are enough to show the row.
		await mount({ username: "ada" }, false, { codeSchedulesEnabled: true });
		expect(host.querySelector('[data-testid="tools-link"]')).not.toBeNull();
	});

	it("opens the Schedules page filtered to Agents on /code", async () => {
		await renderWithApp(
			NavMenu,
			{ conversations: [], user: { username: "ada" }, gatewayIsAdmin: false } as never,
			{
				page: {
					route: { id: "/code" },
					data: { models: [], chatSchedulesEnabled: true, codeSchedulesEnabled: true },
				},
				baseElement: host,
			}
		);
		expect(host.querySelector('[data-testid="tools-link"]')?.getAttribute("href")).toBe(
			"/tools/schedules?kind=agent"
		);
	});

	it("opens the Schedules page filtered to Chats elsewhere when both kinds exist", async () => {
		await mount({ username: "ada" }, false, {
			chatSchedulesEnabled: true,
			codeSchedulesEnabled: true,
		});
		expect(host.querySelector('[data-testid="tools-link"]')?.getAttribute("href")).toBe(
			"/tools/schedules?kind=chat"
		);
	});

	it("marks the Tools row active on the Schedules section and on the other sections", async () => {
		await mount(
			{ username: "ada" },
			false,
			{ chatSchedulesEnabled: true },
			new URL("http://localhost/tools/schedules")
		);
		const active = host.querySelector('[data-testid="tools-link"]');
		expect(active?.className).toContain("bg-selected");
		expect(active?.className).not.toContain("hover:bg-hover");
		host.innerHTML = "";
		await mount({ username: "ada" }, false, {}, new URL("http://localhost/tools/transcription"));
		expect(host.querySelector('[data-testid="tools-link"]')?.className).toContain("bg-selected");
	});

	it("draws the attention badge on the Schedules row only when a run needs attention", async () => {
		const { scheduleAttention } = await import("#lib/stores/scheduleAttention.svelte.ts");
		scheduleAttention.count = 0;
		await mount({ username: "ada" }, false, { chatSchedulesEnabled: true });
		expect(host.querySelector('[data-testid="schedules-attention"]')).toBeNull();
		scheduleAttention.count = 2;
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="schedules-attention"]')?.textContent).toBe("2")
		);
		expect(host.querySelector('[data-testid="tools-link"]')?.getAttribute("aria-label")).toBe(
			"Schedules, 2 need attention"
		);
		scheduleAttention.count = 0;
	});

	it("Tools and Resources are rows with icons, and Settings and Admin only in the user menu", async () => {
		const screen = await mount({ username: "ada" }, true, { chatSchedulesEnabled: true });

		const workspace = host.querySelector('a[href="/resources"]');
		expect(workspace?.querySelector("svg")).not.toBeNull();
		expect(host.querySelector('[data-testid="tools-link"] svg')).not.toBeNull();
		// Same shape: one class string for both rows (the active variant aside).
		expect(workspace?.className).toBe(host.querySelector('[data-testid="tools-link"]')?.className);
		// No manager rows, and Settings/Admin are not rows any more.
		const text = (host.textContent ?? "").replace(/\s+/g, " ");
		expect(text).not.toContain("Knowledge");
		expect(text).not.toContain("MCP Servers");
		expect(host.querySelector('a[href="/settings/application"]')).toBeNull();
		expect(host.querySelector('a[href="/admin"]')).toBeNull();
		await screen.getByTestId("user-menu-button").click();
		await vi.waitFor(() =>
			expect(
				host.querySelector('[data-testid="user-menu"] a[href="/settings/application"]')
			).not.toBeNull()
		);
		expect(host.querySelector('[data-testid="user-menu"] a[href="/admin"]')).not.toBeNull();
	});

	it("keeps the old icon row out: no inline theme, reload or sign-out buttons outside the menu", async () => {
		await mount({ username: "ada" });
		expect(host.querySelector("form")).toBeNull();
		expect(host.querySelector('button[title="Reload"]')).toBeNull();
	});

	it("the signed-out panel keeps Resources and a plain Settings row, and no user menu", async () => {
		await mount(null);

		expect(host.querySelector('a[href="/resources"]')).not.toBeNull();
		expect(host.querySelector('a[href="/settings/application"]')).not.toBeNull();
		expect(host.querySelector('[data-testid="user-menu-button"]')).toBeNull();
		expect(host.querySelector("form")).toBeNull();
	});

	it("heads the panel with the logo and the app's name, a link home", async () => {
		await mount({ username: "ada" });
		const logo = host.querySelector('[data-testid="sidebar-logo"]') as HTMLAnchorElement;
		expect(logo.textContent?.trim()).toBe("chat-ui");
		expect(logo.getAttribute("href")).toMatch(/\/$/);
		expect(host.querySelector('[data-testid="sidebar-switch"]')).toBeNull();
	});

	it("puts New chat under the logo, a link to the start page, with no arrow without agents", async () => {
		await mount({ username: "ada" });
		const link = host.querySelector('[data-testid="new-chat"]') as HTMLAnchorElement;
		expect(link.getAttribute("href")).toBe("/");
		expect(link.textContent?.trim()).toBe("New chat");
		expect(host.querySelector('[data-testid="new-menu"]')).toBeNull();
		const links = [...host.querySelectorAll("a")];
		expect(links.indexOf(link)).toBeLessThan(
			links.findIndex((a) => a.getAttribute("href") === "/projects")
		);
	});

	/** The five places the sidebar leads to, in the order they are drawn. */
	const places = () =>
		[...host.querySelectorAll("a")]
			.map((a) => a.getAttribute("href") ?? "")
			.map((href) => href.replace(/^\/tools.*/, "/tools"))
			.filter((href) => ["/chats", "/tools", "/resources", "/projects", "/code"].includes(href));
	const current = () =>
		[...host.querySelectorAll('[aria-current="page"]')].map((a) => a.getAttribute("href"));

	it("draws All chats, Tools, Resources, Projects, Computers, then the list", async () => {
		await renderWithApp(
			NavMenu,
			{
				conversations: [],
				user: { username: "ada" },
				gatewayIsAdmin: false,
				codeAgentsEnabled: true,
			} as never,
			{ page: { data: { models: [] } }, baseElement: host }
		);
		expect(places()).toEqual(["/chats", "/tools", "/resources", "/projects", "/code"]);
		const computers = host.querySelector('a[href="/code"]') as HTMLElement;
		const list = host.querySelector('[data-testid="sidebar-list"]') as HTMLElement;
		expect(computers.compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(current()).toEqual([]);
	});

	it.each([
		["/chats", "/chats"],
		["/tools/transcription", "/tools"],
		["/resources", "/resources"],
		["/projects", "/projects"],
		["/projects/p1", "/projects"],
		["/code", "/code"],
		["/code?device=d1&ws=w1", "/code"],
		["/code?device=d1&ws=w1&agent=a1", null],
	])("highlights the row of the page: %s", async (path, href) => {
		await renderWithApp(
			NavMenu,
			{
				conversations: [],
				user: { username: "ada" },
				gatewayIsAdmin: false,
				codeAgentsEnabled: true,
			} as never,
			{ page: { data: { models: [] }, url: new URL(path, "http://localhost") }, baseElement: host }
		);
		const active = current();
		expect(active.map((a) => a?.replace(/^\/tools.*/, "/tools"))).toEqual(href ? [href] : []);
	});
});

/** Every address the panel asks, `/api/v3` and what is still on the old routes. */
const AGENT_PATHS = /\/api\/v2\/code|\/api\/v3\/(me|computers|agents|workspaces)/;

describe("NavMenu's list", () => {
	let host: HTMLElement;

	beforeEach(() => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json({ items: [], nextCursor: null, data: [] }))
		);
		host = document.createElement("div");
		host.id = "app";
		document.body.appendChild(host);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		host.remove();
	});

	const chat = {
		id: "c1",
		title: "Plan the offsite",
		updatedAt: new Date(),
		model: "m",
	};

	function mount(conversations: object[]) {
		return renderWithApp(
			NavMenu,
			{ conversations, user: { username: "ada" }, gatewayIsAdmin: false } as never,
			{
				page: { data: { models: [] } },
				baseElement: host,
				// A conversation row asks this store for its live-turn badge.
				context: new Map<unknown, unknown>([
					[ACTIVE_GENERATIONS_CONTEXT_KEY, { has: () => false, ids: () => [] }],
				]),
			}
		);
	}

	it("lists chats under date headings, with no All chats link among them", async () => {
		const screen = await mount([chat]);
		expect(host.textContent).toContain("Plan the offsite");
		const list = host.querySelector('[data-testid="sidebar-list"]') as HTMLElement;
		expect(list.querySelector("h4")?.textContent?.trim()).toBe("Today");
		expect(list.textContent).not.toContain("All chats");
		expect(host.querySelectorAll('a[href="/chats"]')).toHaveLength(1);
		screen.unmount();
	});

	it("says there are no chats when the list is empty, All chats still on top", async () => {
		const screen = await mount([]);
		expect(host.querySelector('[data-testid="all-chats"]')?.getAttribute("href")).toBe("/chats");
		expect(host.textContent).toContain("No chats yet");
		screen.unmount();
	});

	it("lists a project chat with its project's name, and drops the Chats branch", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("/api/v3/projects")
					? Response.json({
							items: [{ id: "p1", name: "Budget", conversationCount: 1 }],
							nextCursor: null,
						})
					: Response.json({ items: [], nextCursor: null })
			)
		);
		const screen = await mount([{ ...chat, projectId: "p1" }]);
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="conv-project"]')?.textContent?.trim()).toBe("Budget")
		);
		expect(host.querySelector('button[aria-label="Collapse Chats"]')).toBeNull();
		screen.unmount();
	});

	it("shows the unread dot on a row of a chat that was answered", async () => {
		const screen = await mount([chat, { ...chat, id: "c2", unread: true }]);
		const dots = host.querySelectorAll('[data-testid="unread-dot"]');
		expect(dots).toHaveLength(1);
		expect(dots[0].closest("div")?.querySelector("a")?.getAttribute("href")).toBe(
			"/conversation/c2"
		);
		screen.unmount();
	});

	it("does not take a project chat out of its project when its own row is dragged in the list", async () => {
		const screen = await mount([{ ...chat, projectId: "p1" }]);
		const list = host.querySelector('[data-testid="sidebar-list"]') as HTMLElement;
		const source = list.querySelector('[draggable="true"]') as HTMLElement;
		const transfer = new DataTransfer();
		const fire = (target: HTMLElement, type: string) => {
			const event = new DragEvent(type, {
				dataTransfer: transfer,
				bubbles: true,
				cancelable: true,
			});
			target.dispatchEvent(event);
			return event;
		};
		fire(source, "dragstart");
		expect(chatDrag.current).toMatchObject({ id: "c1", projectId: "p1", fromList: true });
		// Not accepted as a drop: the event is left alone, and the drag stays unused.
		expect(fire(list, "dragover").defaultPrevented).toBe(false);
		expect(fire(list, "drop").defaultPrevented).toBe(false);
		fire(source, "dragend");
		// The same chat dragged from under Projects is taken out.
		chatDrag.current = { id: "c1", title: chat.title, projectId: "p1" };
		expect(fire(list, "dragover").defaultPrevented).toBe(true);
		chatDrag.current = null;
		screen.unmount();
	});

	it("has no Computers branch and no New menu without agents, and asks nothing of /code", async () => {
		const fetchSpy = vi.fn(async (input: RequestInfo | URL) =>
			AGENT_PATHS.test(String(input))
				? Response.json({})
				: Response.json({ items: [], nextCursor: null, data: [] })
		);
		vi.stubGlobal("fetch", fetchSpy);
		const screen = await mount([chat]);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(host.querySelector('a[href="/code"]')).toBeNull();
		expect(host.querySelector('[data-testid="new-menu"]')).toBeNull();
		expect(fetchSpy.mock.calls.filter(([input]) => AGENT_PATHS.test(String(input)))).toEqual([]);
		screen.unmount();
	});
});

/**
 * The computers in the sidebar: closed until opened, marks on rows, and the /code sign-in.
 */
describe("NavMenu's computers", () => {
	let host: HTMLElement;
	const screens: { unmount(): unknown }[] = [];
	const fresh = {
		enabled: true,
		fresh: true,
		reauthPath: "/login?reauth=1&next=/code",
		freshUntil: new Date(Date.now() + 3_600_000).toISOString(),
	};
	const device = (id: string, extra: object = {}) => ({
		id,
		name: `box-${id}`,
		status: "paired",
		online: true,
		...extra,
	});
	const agent = (id: string, extra: object = {}) => ({
		id,
		title: `Session ${id}`,
		workspaceId: "w1",
		state: "idle",
		updatedAt: new Date().toISOString(),
		...extra,
	});

	function stubFetch(status: Record<string, unknown> = fresh) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("/api/v3/me")
					? meResponse(status)
					: Response.json({ items: [], nextCursor: null, data: [] })
			)
		);
	}

	async function mount(opts: { routeId?: string; conversations?: object[]; url?: URL } = {}) {
		const screen = await renderWithApp(
			NavMenu,
			{
				conversations: opts.conversations ?? [],
				user: { username: "ada" },
				gatewayIsAdmin: false,
				codeAgentsEnabled: true,
			} as never,
			{
				page: {
					route: { id: opts.routeId ?? "/" },
					data: { models: [], user: { id: "u1" } },
					...(opts.url ? { url: opts.url } : {}),
				},
				baseElement: host,
				context: new Map<unknown, unknown>([
					[ACTIVE_GENERATIONS_CONTEXT_KEY, { has: () => false, ids: () => [] }],
				]),
			}
		);
		screens.push(screen);
		return screen;
	}

	const chevron = () =>
		host.querySelector('button[aria-label$=" Computers"]') as HTMLButtonElement | null;

	beforeEach(() => {
		localStorage.clear();
		resetCodeReauth();
		clearCodePanelCache();
		clearPending();
		computersBranch.open = false;
		computersBranch.restored = false;
		listDevices.mockReset();
		listDevices.mockResolvedValue({ devices: [] });
		listAgents.mockReset();
		listAgents.mockResolvedValue({ agents: [] });
		listSessionChats.mockReset();
		listSessionChats.mockResolvedValue({ links: [] });
		host = document.createElement("div");
		host.id = "app";
		document.body.appendChild(host);
	});

	afterEach(() => {
		// Unmount first: a live sidebar would ask /status again the moment the store is reset.
		for (const screen of screens.splice(0)) screen.unmount();
		vi.unstubAllGlobals();
		resetCodeReauth();
		clearPending();
		host.remove();
	});

	it("starts closed, saying how many computers are online, and remembers being opened", async () => {
		stubFetch();
		listDevices.mockResolvedValue({
			devices: [device("a"), device("b"), device("c", { online: false })],
		});
		await mount();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="computers-online"]')?.textContent).toBe("2 online")
		);
		expect(chevron()?.getAttribute("aria-expanded")).toBe("false");
		expect(host.querySelector('[data-testid="device-rail"]')).toBeNull();
		chevron()?.click();
		await vi.waitFor(() => expect(host.textContent).toContain("box-a"));
		expect(host.querySelector('[data-testid="computers-online"]')).toBeNull();
		expect(localStorage.getItem("nav.computers.open")).toBe("true");
	});

	it("says nothing beside Computers when none is paired, and stays closed on /code", async () => {
		stubFetch();
		await mount({ routeId: "/code" });
		await vi.waitFor(() => expect(listDevices).toHaveBeenCalled());
		expect(host.querySelector('[data-testid="computers-online"]')).toBeNull();
		expect(chevron()?.getAttribute("aria-expanded")).toBe("false");
	});

	it("lists a session no chat started, holds back a chat's, and marks the chat", async () => {
		stubFetch();
		listDevices.mockResolvedValue({ devices: [device("a")] });
		listAgents.mockResolvedValue({
			agents: [agent("alone"), agent("mine", { state: "waiting-permission" })],
		});
		listSessionChats.mockResolvedValue({
			links: [{ deviceId: "a", sessionId: "mine", conversationId: "c1" }],
		});
		await mount({ conversations: [{ id: "c1", title: "Fix it", updatedAt: new Date() }] });
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="session-list-row"]')?.textContent).toContain(
				"Session alone"
			)
		);
		const rows = host.querySelectorAll('[data-testid="session-list-row"]');
		expect(rows).toHaveLength(1);
		expect(rows[0].getAttribute("href")).toBe("/code?device=a&ws=w1&agent=alone");
		expect(rows[0].querySelector('[data-testid="session-computer"]')?.textContent?.trim()).toBe(
			"box-a"
		);
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="session-mark"]')?.textContent?.trim()).toBe(
				"Needs you"
			)
		);
	});

	it("says Sign in again beside a closed branch, and shows the card when opened", async () => {
		stubFetch({ enabled: true, fresh: false, reauthPath: "/login?reauth=1&next=/code" });
		await mount();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="computers-sign-in"]')).not.toBeNull()
		);
		expect(host.querySelector('[data-testid="code-reauth-card"]')).toBeNull();
		chevron()?.click();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="code-reauth-card"]')).not.toBeNull()
		);
		expect(listDevices).not.toHaveBeenCalled();
		expect(host.querySelector('[data-testid="device-rail"]')).toBeNull();
	});

	it("leaves the prompt to the panel on /code, so there is one card, not two", async () => {
		stubFetch({ enabled: true, fresh: false, reauthPath: "/login?reauth=1&next=/code" });
		await mount({ routeId: "/code" });
		await vi.waitFor(() => expect(codeReauth.required).toBe(true));
		chevron()?.click();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(host.querySelector('[data-testid="code-reauth-card"]')).toBeNull();
	});

	it("drops the computers when a call finds the sign-in stale", async () => {
		stubFetch();
		listDevices.mockResolvedValue({ devices: [device("a")] });
		listAgents.mockResolvedValue({ agents: [agent("alone")] });
		await mount();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="session-list-row"]')).not.toBeNull()
		);
		const calls = listDevices.mock.calls.length;
		flagCodeReauth();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="session-list-row"]')).toBeNull()
		);
		expect(listDevices.mock.calls.length).toBe(calls);
	});

	it("opens a menu with New chat and New session from the arrow, by keyboard", async () => {
		stubFetch();
		await mount();
		const arrow = host.querySelector('[data-testid="new-menu"]') as HTMLElement;
		expect(arrow.getAttribute("aria-label")).toBeTruthy();
		arrow.focus();
		await userEvent.keyboard("{Enter}");
		await vi.waitFor(() =>
			expect(document.querySelector('[data-testid="new-agent-session"]')).not.toBeNull()
		);
		const text = document.querySelector('[data-testid="new-menu-chat"]')?.textContent;
		expect(text).toContain("Ask the assistant");
		// No machine is paired: the chooser opens the Pair dialog.
		(document.querySelector('[data-testid="new-agent-session"]') as HTMLElement).click();
		await vi.waitFor(() => expect(document.body.textContent).toContain("Pair"));
		expect(document.querySelector('[data-testid="new-agent-machine"]')).toBeNull();
	});

	it("keeps New chat and the arrow the same height, on a phone and on a desktop", async () => {
		stubFetch();
		await mount();
		for (const width of [320, 390, 1200]) {
			await browserPage.viewport(width, 800);
			const want = width < 640 ? 44 : 32;
			for (const id of ["new-chat", "new-menu"]) {
				const box = (
					host.querySelector(`[data-testid="${id}"]`) as HTMLElement
				).getBoundingClientRect();
				expect(box.height).toBe(want);
			}
		}
	});

	it("files a session spawned by a chat's session under that chat, not on a row of its own", async () => {
		stubFetch();
		listDevices.mockResolvedValue({ devices: [device("a")] });
		listAgents.mockResolvedValue({
			agents: [
				agent("mine"),
				agent("child", {
					state: "waiting-permission",
					spawnedBy: { sessionId: "mine", title: "Session mine" },
				}),
				agent("free"),
				agent("its", { spawnedBy: { sessionId: "free", title: "Session free" } }),
			],
		});
		listSessionChats.mockResolvedValue({
			links: [{ deviceId: "a", sessionId: "mine", conversationId: "c1" }],
		});
		await mount({ conversations: [{ id: "c1", title: "Fix it", updatedAt: new Date() }] });
		await vi.waitFor(() =>
			expect(host.querySelectorAll('[data-testid="session-list-row"]')).toHaveLength(2)
		);
		const text = [...host.querySelectorAll('[data-testid="session-list-row"]')]
			.map((row) => row.textContent)
			.join();
		expect(text).toContain("Session free");
		expect(text).toContain("Session its");
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="session-mark"]')?.textContent?.trim()).toBe(
				"Needs you"
			)
		);
	});

	it("leaves out the sessions of a computer that was revoked", async () => {
		stubFetch();
		listDevices.mockResolvedValue({
			devices: [device("a"), device("gone", { reenroll: "revoked" })],
		});
		listAgents.mockImplementation(async (id: string) => ({
			agents: [agent(`on-${id}`)],
		}));
		await mount();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="session-list-row"]')?.textContent).toContain(
				"Session on-a"
			)
		);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(host.querySelectorAll('[data-testid="session-list-row"]')).toHaveLength(1);
		expect(host.querySelector('[data-testid="computers-online"]')?.textContent).toBe("1 online");
	});

	it("marks a session's row as the open one only on /code", async () => {
		stubFetch();
		listDevices.mockResolvedValue({ devices: [device("a")] });
		listAgents.mockResolvedValue({ agents: [agent("alone")] });
		const row = () => host.querySelector('[data-testid="session-list-row"]');
		const url = new URL("http://localhost/code?device=a&ws=w1&agent=alone");
		await mount({ url, routeId: "/conversation/[id]" });
		await vi.waitFor(() => expect(row()).not.toBeNull());
		expect(row()?.parentElement?.className).not.toContain("bg-selected");
		screens.splice(0).forEach((screen) => screen.unmount());
		await mount({ url, routeId: "/code" });
		await vi.waitFor(() => expect(row()?.parentElement?.className).toContain("bg-selected"));
	});

	it("has no sideways scroll at phone width", async () => {
		stubFetch();
		listDevices.mockResolvedValue({
			devices: [device("a", { name: "a-very-long-computer-name-indeed.example.org" })],
		});
		listAgents.mockResolvedValue({
			agents: [agent("alone", { title: "An extremely long session title ".repeat(5) })],
		});
		host.style.width = "320px";
		await mount({
			conversations: [
				{ id: "c1", title: "An extremely long chat title ".repeat(5), updatedAt: new Date() },
			],
		});
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="session-list-row"]')).not.toBeNull()
		);
		const list = host.querySelector('[data-testid="sidebar-list"]') as HTMLElement;
		expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
		for (const row of list.querySelectorAll('[data-testid="session-list-row"], a')) {
			expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(
				list.getBoundingClientRect().right
			);
		}
	});

	it("does not read the session links again when the list only grows", async () => {
		stubFetch();
		listDevices.mockResolvedValue({ devices: [device("a")] });
		listAgents.mockResolvedValue({ agents: [agent("alone")] });
		const first = { id: "c1", title: "One", updatedAt: new Date() };
		const screen = await mount({ conversations: [first] });
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="session-list-row"]')).not.toBeNull()
		);
		const calls = listSessionChats.mock.calls.length;
		await screen.rerender({
			conversations: [first, { ...first, id: "c2", title: "Two" }],
		} as never);
		await screen.rerender({ conversations: [first] } as never);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(listSessionChats.mock.calls.length).toBe(calls);
	});
});

describe("NavMenu's paging", () => {
	let host: HTMLElement;

	beforeEach(() => {
		host = document.createElement("div");
		host.id = "app";
		document.body.appendChild(host);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		host.remove();
	});

	const at = new Date().toISOString();

	it("reads on from the cursor of the list it was given, and stops at the last page", async () => {
		const asked: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				if (!String(input).includes("/api/v3/conversations")) return Response.json({});
				asked.push(String(input));
				return Response.json(chatListBody([{ id: "old", title: "Older chat", updatedAt: at }]));
			})
		);
		const screen = await renderWithApp(
			NavMenu,
			{
				conversations: [{ id: "c1", title: "Newer chat", updatedAt: new Date() }],
				nextCursor: "after-first",
				user: { username: "ada" },
				gatewayIsAdmin: false,
			} as never,
			{
				page: { data: { models: [] } },
				baseElement: host,
				context: new Map<unknown, unknown>([
					[ACTIVE_GENERATIONS_CONTEXT_KEY, { has: () => false }],
				]),
			}
		);
		await vi.waitFor(() => expect(host.textContent).toContain("Older chat"));
		// The scroll marker fires every 250 ms: none of it may ask again.
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatch(/\/api\/v3\/conversations\?cursor=after-first$/);
		screen.unmount();
	});

	it("drops a page of the list it had before a refresh, and reads the new one's", async () => {
		const asked: string[] = [];
		let answer = () => {};
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (!url.includes("/api/v3/conversations")) return Response.json({});
				asked.push(url);
				if (url.endsWith("cursor=after-first")) {
					await new Promise<void>((resolve) => (answer = resolve));
					return Response.json(chatListBody([{ id: "old", title: "Stale chat", updatedAt: at }]));
				}
				return Response.json(chatListBody([{ id: "next", title: "Next chat", updatedAt: at }]));
			})
		);
		const props = (title: string, nextCursor: string) =>
			({
				conversations: [{ id: title, title, updatedAt: new Date() }],
				nextCursor,
				user: { username: "ada" },
				gatewayIsAdmin: false,
			}) as never;
		const screen = await renderWithApp(NavMenu, props("First chat", "after-first"), {
			page: { data: { models: [] } },
			baseElement: host,
			context: new Map<unknown, unknown>([[ACTIVE_GENERATIONS_CONTEXT_KEY, { has: () => false }]]),
		});
		await vi.waitFor(() => expect(asked).toHaveLength(1));
		await screen.rerender(props("Refreshed chat", "after-refresh"));
		answer();
		await vi.waitFor(() => expect(host.textContent).toContain("Next chat"));
		expect(asked[1]).toMatch(/cursor=after-refresh$/);
		expect(host.textContent).not.toContain("Stale chat");
		screen.unmount();
	});

	it("leaves the pages it reads on to the store, where a fresh read of the top keeps them", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("/api/v3/conversations")
					? Response.json(chatListBody([{ id: "old", title: "Older chat", updatedAt: at }]))
					: Response.json({})
			)
		);
		const convsStore = newConversationsStore();
		convsStore.init([{ id: "c1", title: "Newer chat", updatedAt: new Date() }], "after-first");
		const screen = await renderWithApp(
			NavMenu,
			{
				conversations: convsStore.list,
				nextCursor: "after-first",
				user: { username: "ada" },
				gatewayIsAdmin: false,
			} as never,
			{
				page: { data: { models: [] } },
				baseElement: host,
				context: new Map<unknown, unknown>([
					[ACTIVE_GENERATIONS_CONTEXT_KEY, { has: () => false }],
					[CONVERSATIONS_CONTEXT_KEY, convsStore],
				]),
			}
		);
		await vi.waitFor(() => expect(convsStore.list.map((chat) => chat.id)).toEqual(["c1", "old"]));
		expect(convsStore.nextCursor).toBeNull();
		screen.unmount();
	});

	it("asks for nothing more when the first page was the last", async () => {
		const fetch = vi.fn(async () => Response.json({}));
		vi.stubGlobal("fetch", fetch);
		const screen = await renderWithApp(
			NavMenu,
			{ conversations: [], nextCursor: null, user: null, gatewayIsAdmin: false } as never,
			{ page: { data: { models: [] } }, baseElement: host }
		);
		await new Promise((resolve) => setTimeout(resolve, 600));
		expect(fetch.mock.calls.filter((call) => String(call).includes("conversations"))).toEqual([]);
		screen.unmount();
	});
});
