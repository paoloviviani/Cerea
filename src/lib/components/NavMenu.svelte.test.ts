import NavMenu from "./NavMenu.svelte";
import { chatListBody } from "./__tests__/chatList.ts";
import { renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { page as browserPage } from "vitest/browser";
import superjson from "superjson";
import {
	codeReauth,
	resetCodeReauth,
	flagCodeReauth,
	signOutRedirect,
} from "#lib/stores/codeReauth.svelte.ts";
import { clearCodeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { codeNav } from "#lib/stores/codeNav.svelte.ts";
import { codeNeedsYou, publishPending, clearPending } from "#lib/stores/codeNeedsYou.svelte.ts";
import { ACTIVE_GENERATIONS_CONTEXT_KEY } from "#lib/stores/activeGenerations.svelte.ts";

// NavMenu mounts the sidebar tree, whose project rows read the
// connector stores: those read a deployment name off the environment at
// module scope, and the bare name is all a test needs (same mock as the
// ConnectorsSection suite).
vi.mock("$env/dynamic/public", () => ({ env: { PUBLIC_APP_NAME: "chat-ui" } }));

const listDevices = vi.hoisted(() => vi.fn());
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listDevices,
	// Never answered: a test sets the attention count itself, which a read would overwrite.
	listSchedules: () => new Promise(() => {}),
}));

/**
 * The sidebar's foot, after the managers moved into the workspace and the
 * profile menu became a static footer: Workspace, Settings and (for
 * administrators) Admin are rows; the footer names the person and carries the
 * theme switch and the sign-out form inline. Models, Knowledge and MCP Servers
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

	it("has one Tools row in the foot group, above Resources, for signed-in users: it opens Schedules when scheduled actions are on, else the Tools page", async () => {
		await mount({ username: "ada" }, false, { chatSchedulesEnabled: true });
		const row = host.querySelector('[data-testid="tools-link"]');
		expect(row?.getAttribute("href")).toBe("/tools/schedules");
		// Not at the top of the tree any more: after Projects and Chats, before Resources.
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

	it("opens the Schedules page filtered to Chats from the chats list when both kinds exist", async () => {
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

	it("the foot has Tools and Resources rows with icons, and Settings and Admin only in the user menu", async () => {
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

	it("has no wordmark: the ridge links home and is named for the app", async () => {
		await mount({ username: "ada" });
		expect(host.querySelector('[data-testid="sidebar-wordmark"]')).toBeNull();
		const logo = host.querySelector('[data-testid="sidebar-logo"]') as HTMLAnchorElement;
		expect(logo.getAttribute("aria-label")).toBe("chat-ui");
		expect(logo.getAttribute("href")).toMatch(/\/$/);
	});

	it("puts the Chats | Recent | Agents switch on the logo's row, with names for icon-only widths", async () => {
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
		const head = host.querySelector('[data-testid="sidebar-head"]') as HTMLElement;
		expect(head.querySelector('[data-testid="sidebar-logo"]')).not.toBeNull();
		const chats = head.querySelector('[data-testid="sidebar-view-chats"]') as HTMLElement;
		expect(chats.getAttribute("aria-label")).toBe("Chats");
		expect(chats.getAttribute("title")).toBe("Chats");
		const row = head.getBoundingClientRect();
		const sw = (
			head.querySelector('[data-testid="sidebar-switch"]') as HTMLElement
		).getBoundingClientRect();
		expect(Math.abs(sw.top + sw.height / 2 - (row.top + row.height / 2))).toBeLessThan(2);
	});

	it("puts New chat under the logo, in the top block, as a link to the start page", async () => {
		await mount({ username: "ada" });
		const link = host.querySelector('[data-testid="new-chat"]') as HTMLAnchorElement;
		expect(link.getAttribute("href")).toBe("/");
		expect(link.textContent?.trim()).toBe("New chat");
		const links = [...host.querySelectorAll("a")];
		expect(links.indexOf(link)).toBeLessThan(
			links.findIndex((a) => a.getAttribute("href") === "/projects")
		);
	});
});

/**
 * Projects and Chats are pages as well as folders: the label opens the page
 * (the list of projects, the searchable list of chats) and only the chevron
 * expands or collapses the branch.
 */
describe("NavMenu's Chats header", () => {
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

	const chat = {
		id: "c1",
		title: "Plan the offsite",
		updatedAt: new Date(),
		model: "m",
	};

	function mount() {
		return renderWithApp(
			NavMenu,
			{ conversations: [chat], user: { username: "ada" }, gatewayIsAdmin: false } as never,
			{
				page: { data: { models: [] } },
				baseElement: host,
				// A conversation row asks this store for its live-turn badge.
				context: new Map<unknown, unknown>([
					[ACTIVE_GENERATIONS_CONTEXT_KEY, { has: () => false }],
				]),
			}
		);
	}

	it("the label links to /chats and following it leaves the branch open", async () => {
		await mount();

		const link = host.querySelector('a[href="/chats"]') as HTMLAnchorElement;
		expect(link.textContent?.trim()).toBe("Chats");
		let followed = false;
		link.addEventListener("click", (event) => {
			followed = !event.defaultPrevented;
			event.preventDefault();
		});
		link.click();

		expect(followed).toBe(true);
		expect(host.textContent).toContain("Plan the offsite");
		expect(host.querySelector('button[aria-label="Collapse Chats"]')).not.toBeNull();
	});

	it("the chevron alone collapses and expands the list", async () => {
		await mount();
		expect(host.textContent).toContain("Plan the offsite");

		(host.querySelector('button[aria-label="Collapse Chats"]') as HTMLElement).click();
		await vi.waitFor(() => expect(host.textContent).not.toContain("Plan the offsite"));
		const expand = host.querySelector('button[aria-label="Expand Chats"]') as HTMLElement;
		expect(expand.getAttribute("aria-expanded")).toBe("false");

		expand.click();
		await vi.waitFor(() => expect(host.textContent).toContain("Plan the offsite"));
		expect(host.querySelector('button[aria-label="Collapse Chats"]')).not.toBeNull();
	});

	it("both headers are links with a chevron of their own, each a link and a button of its own", async () => {
		await mount();

		expect(host.querySelector('a[href="/projects"]')).not.toBeNull();
		expect(host.querySelector('button[aria-label="Expand Projects"]')).not.toBeNull();
		expect(host.querySelector('a[href="/chats"]')).not.toBeNull();
		expect(host.querySelector('button[aria-label="Collapse Chats"]')).not.toBeNull();
	});
});

/**
 * The agents side of the sidebar while the /code sign-in is stale: the
 * Chats | Recent | Agents switch stays, and the machine tree does not exist — nothing
 * is asked of a machine, so nothing it said can be drawn.
 */
describe("NavMenu's agents list and the /code sign-in", () => {
	let host: HTMLElement;
	let screen: { unmount(): unknown } | undefined;

	function stubFetch(status: Record<string, unknown>) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) =>
				String(input).includes("/api/v2/code/status")
					? new Response(superjson.stringify(status), { status: 200 })
					: Response.json({ items: [], nextCursor: null })
			)
		);
	}

	async function mount(routeId = "/code") {
		screen = await renderWithApp(
			NavMenu,
			{
				conversations: [],
				user: { username: "ada" },
				gatewayIsAdmin: false,
				codeAgentsEnabled: true,
			} as never,
			{ page: { route: { id: routeId }, data: { models: [] } }, baseElement: host }
		);
		return screen;
	}

	/** A chat page with the Agents tab picked: where the sidebar is the only
	 * place that can say the sign-in is stale. */
	function mountAgentsTabOnAChat() {
		codeNav.view = "agents";
		return mount("/");
	}

	beforeEach(() => {
		resetCodeReauth();
		// The device list is a module-level store that skips a re-read while fresh.
		clearCodeDeviceList();
		codeNav.view = "auto";
		listDevices.mockReset();
		listDevices.mockResolvedValue({ devices: [] });
		host = document.createElement("div");
		host.id = "app";
		document.body.appendChild(host);
	});

	afterEach(() => {
		// Unmount first: the sidebar's effect reads `codeReauth.checked`, so a
		// component left mounted re-asks /status the moment the store is reset
		// below, with the stub already gone (a real request to the dev server,
		// whose answer the next test then shares through `statusInflight`).
		screen?.unmount();
		screen = undefined;
		vi.unstubAllGlobals();
		resetCodeReauth();
		host.remove();
	});

	it("says the sign-in is stale in the Agents view, with the reauth link", async () => {
		stubFetch({ enabled: true, fresh: false, reauthPath: "/login?reauth=1&next=/code" });
		mountAgentsTabOnAChat();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="code-reauth-card"]')).not.toBeNull()
		);
		const card = host.querySelector('[data-testid="code-reauth-card"]');
		expect(card?.getAttribute("data-variant")).toBe("stale");
		expect(card?.querySelector("a")?.getAttribute("href")).toBe("/login?reauth=1&next=/code");
		expect(host.querySelector('[data-testid="device-rail"]')).toBeNull();
	});

	it("offers the plain sign-in in the Agents view when there is no session", async () => {
		stubFetch({
			enabled: true,
			fresh: false,
			signedIn: false,
			reauthPath: "/login?reauth=1&next=/code",
			signInPath: "/login?next=/code",
		});
		// Keep the test page where it is: the status answer would redirect it.
		const go = vi.spyOn(signOutRedirect, "go").mockImplementation(() => {});
		try {
			mountAgentsTabOnAChat();
			await vi.waitFor(() =>
				expect(host.querySelector('[data-testid="code-reauth-card"]')).not.toBeNull()
			);
			const card = host.querySelector('[data-testid="code-reauth-card"]');
			expect(card?.getAttribute("data-variant")).toBe("signed-out");
			expect(card?.querySelector("a")?.getAttribute("href")).toBe("/login?next=/code");
		} finally {
			go.mockRestore();
		}
	});

	it("leaves the prompt to the panel on /code, so there is one card, not two", async () => {
		stubFetch({ enabled: true, fresh: false, reauthPath: "/login?reauth=1&next=/code" });
		await mount("/code");
		await vi.waitFor(() => expect(codeReauth.required).toBe(true));
		expect(host.querySelector('[data-testid="code-reauth-card"]')).toBeNull();
		expect(host.querySelector('[data-testid="device-rail"]')).toBeNull();
	});

	it("shows no prompt, only the tree, when the sign-in is fresh", async () => {
		stubFetch({
			enabled: true,
			fresh: true,
			reauthPath: "/login?reauth=1&next=/code",
			freshUntil: new Date(Date.now() + 3_600_000).toISOString(),
		});
		await mount();
		await vi.waitFor(() => expect(host.textContent).toContain("Pair a computer"));
		expect(host.querySelector('[data-testid="code-reauth-card"]')).toBeNull();
	});

	it("keeps only the Chats | Recent | Agents switch, and asks no machine, while stale", async () => {
		stubFetch({ enabled: true, fresh: false, reauthPath: "/login?reauth=1&next=/code" });
		await mount();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="sidebar-view-agents"]')).not.toBeNull()
		);
		// Wait for the answer itself: before it, an absent tree proves nothing.
		await vi.waitFor(() => expect(codeReauth.required).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(host.querySelector('[data-testid="sidebar-view-chats"]')).not.toBeNull();
		expect(listDevices).not.toHaveBeenCalled();
		// No tree: the tree's own markers and its pairing control are absent.
		expect(host.querySelector('[data-testid="device-rail"]')).toBeNull();
		expect((host.textContent ?? "").replace(/\s+/g, " ")).not.toContain("Pair a computer");
	});

	it("gives the New buttons the switch's height, on a phone and on a desktop", async () => {
		stubFetch({
			enabled: true,
			fresh: true,
			reauthPath: "/login?reauth=1&next=/code",
			freshUntil: new Date(Date.now() + 3_600_000).toISOString(),
		});
		codeNav.view = "chats";
		await mount("/");
		const sw = () => host.querySelector('[data-testid="sidebar-switch"]') as HTMLElement;
		await vi.waitFor(() => expect(sw()).not.toBeNull());
		for (const width of [390, 1200]) {
			await browserPage.viewport(width, 800);
			const newChat = host.querySelector('[data-testid="new-chat"]') as HTMLElement;
			const want = width < 640 ? 44 : 36;
			expect(sw().getBoundingClientRect().height).toBe(want);
			expect(newChat.getBoundingClientRect().height).toBe(want);
		}
		(host.querySelector('[data-testid="sidebar-view-agents"]') as HTMLElement).click();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="new-agent-session"]')).not.toBeNull()
		);
		for (const width of [390, 1200]) {
			await browserPage.viewport(width, 800);
			const newSession = host.querySelector('[data-testid="new-agent-session"]') as HTMLElement;
			const want = width < 640 ? 44 : 36;
			expect(sw().getBoundingClientRect().height).toBe(want);
			expect(newSession.getBoundingClientRect().height).toBe(want);
		}
	});

	it("puts the switch under the logo and above the list, and New session follows it in Agents mode", async () => {
		stubFetch({
			enabled: true,
			fresh: true,
			reauthPath: "/login?reauth=1&next=/code",
			freshUntil: new Date(Date.now() + 3_600_000).toISOString(),
		});
		codeNav.view = "chats";
		await mount("/");
		const sw = () => host.querySelector('[data-testid="sidebar-view-chats"]') as HTMLElement;
		await vi.waitFor(() => expect(sw()).not.toBeNull());
		// Chats mode: New chat, and the switch is above the Projects tree.
		expect(host.querySelector('[data-testid="new-chat"]')).not.toBeNull();
		expect(host.querySelector('[data-testid="new-agent-session"]')).toBeNull();
		const all = [...host.querySelectorAll("*")];
		const projects = host.querySelector('a[href="/projects"]') as Element;
		expect(all.indexOf(sw())).toBeLessThan(all.indexOf(projects));
		// Agents mode: the button follows the switch.
		(host.querySelector('[data-testid="sidebar-view-agents"]') as HTMLElement).click();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="new-agent-session"]')).not.toBeNull()
		);
		expect(host.querySelector('[data-testid="new-chat"]')).toBeNull();
		expect(host.querySelector('[data-testid="new-agent-session"]')?.textContent?.trim()).toBe(
			"New session"
		);
		// No machine is paired: the button opens the Pair dialog, not the chooser.
		(host.querySelector('[data-testid="new-agent-session"]') as HTMLElement).click();
		await vi.waitFor(() => expect(document.body.textContent).toContain("Pair"));
		expect(document.querySelector('[data-testid="new-agent-machine"]')).toBeNull();
	});

	it("badges the Agents option with the asks waiting, and names the count for a screen reader", async () => {
		stubFetch({
			enabled: true,
			fresh: true,
			reauthPath: "/login?reauth=1&next=/code",
			freshUntil: new Date(Date.now() + 3_600_000).toISOString(),
		});
		await mount("/");
		const agents = () => host.querySelector('[data-testid="sidebar-view-agents"]');
		await vi.waitFor(() => expect(agents()).not.toBeNull());
		expect(host.querySelector('[data-testid="sidebar-agents-badge"]')).toBeNull();
		expect(agents()?.getAttribute("aria-label")).toBeNull();
		publishPending([
			{ deviceId: "d1", sessionId: "a1" },
			{ deviceId: "d1", sessionId: "a2" },
		]);
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="sidebar-agents-badge"]')?.textContent).toBe("2")
		);
		expect(agents()?.getAttribute("aria-label")).toBe("Agents, 2 need you");
		publishPending([{ deviceId: "d1", sessionId: "a1" }]);
		await vi.waitFor(() =>
			expect(agents()?.getAttribute("aria-label")).toBe("Agents, 1 needs you")
		);
		clearPending();
		await vi.waitFor(() =>
			expect(host.querySelector('[data-testid="sidebar-agents-badge"]')).toBeNull()
		);
		expect(codeNeedsYou.pending).toHaveLength(0);
	});

	it("draws the tree once the sign-in is known to be fresh, and drops it when a call finds it stale", async () => {
		stubFetch({
			enabled: true,
			fresh: true,
			reauthPath: "/login?reauth=1&next=/code",
			freshUntil: new Date(Date.now() + 3_600_000).toISOString(),
		});
		await mount();
		await vi.waitFor(() => expect(listDevices).toHaveBeenCalled());
		await vi.waitFor(() => expect(host.textContent).toContain("Pair a computer"));
		const calls = listDevices.mock.calls.length;
		flagCodeReauth();
		await vi.waitFor(() => expect(host.textContent).not.toContain("Pair a computer"));
		expect(host.querySelector('[data-testid="sidebar-view-agents"]')).not.toBeNull();
		expect(listDevices.mock.calls.length).toBe(calls);
	});

	it("offers no Agents button, and asks /status for nobody, when the person is denied", async () => {
		// ADR 0096: the agents half is per-person. `codeAgentsEnabled` reaches this
		// component already decided (the layout's awaited /v1/me answer, and
		// feature-flags' own per-person answer) — with it false nothing of the
		// panel exists: no Agents button, no tree, no /status request. The
		// Chats | Recent switch stays: Recent lists chats only for them.
		const fetchSpy = vi.fn(async (input: RequestInfo | URL) =>
			String(input).includes("/api/v2/code/status")
				? new Response(superjson.stringify({ enabled: true, fresh: true }), { status: 200 })
				: Response.json({ items: [], nextCursor: null })
		);
		vi.stubGlobal("fetch", fetchSpy);
		await renderWithApp(
			NavMenu,
			{
				conversations: [],
				user: { username: "ada" },
				gatewayIsAdmin: false,
				codeAgentsEnabled: false,
			} as never,
			{ page: { route: { id: "/" }, data: { models: [] } }, baseElement: host }
		);

		expect(host.querySelector('[data-testid="sidebar-view-agents"]')).toBeNull();
		expect(host.querySelector('[data-testid="sidebar-view-chats"]')).not.toBeNull();
		expect(host.querySelector('[data-testid="sidebar-view-recent"]')).not.toBeNull();
		expect(host.querySelector("[data-testid='device-rail']")).toBeNull();
		expect(fetchSpy.mock.calls.filter(([input]) => String(input).includes("/api/v2/code"))).toEqual(
			[]
		);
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
