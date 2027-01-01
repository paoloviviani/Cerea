import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPending, publishPending } from "#lib/stores/codeNeedsYou.svelte.ts";
import { page } from "vitest/browser";
import { renderWithApp, unmountRendered } from "#lib/components/__tests__/renderWithApp.ts";
import { codeDeviceList, type CodeDeviceView } from "#lib/stores/codeDeviceList.svelte.ts";
import { codeTreeCache } from "#lib/stores/codeTreeCache.svelte.ts";
import { clearCloud } from "#lib/stores/cloudEnvironments.svelte.ts";
import type { EnvironmentView } from "#lib/types/CloudEnvironment.ts";
import AgentsStart from "./AgentsStart.svelte";

const api = vi.hoisted(() => ({
	agents: vi.fn(),
	workspaces: vi.fn(),
	confirm: vi.fn(async () => ({ confirmed: true })),
	revoke: vi.fn(async () => {}),
	archiveWorkspace: vi.fn(async () => {}),
	archiveAgent: vi.fn(async () => {}),
	devices: vi.fn(),
	cloud: vi.fn(),
	upgrade: vi.fn(async () => ({ started: true })),
}));

vi.mock("#lib/cloudApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/cloudApi.ts")>()),
	loadCloud: api.cloud,
}));

vi.mock("$env/dynamic/public", () => ({
	env: { PUBLIC_APP_ASSETS: "chatui", PUBLIC_APP_NAME: "chat-ui" },
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listAgents: api.agents,
	listWorkspaces: api.workspaces,
	confirmDevice: api.confirm,
	revokeDevice: api.revoke,
	archiveWorkspace: api.archiveWorkspace,
	archiveAgent: api.archiveAgent,
	listDevices: api.devices,
	startUpgrade: api.upgrade,
}));

const device = (online: boolean) =>
	({ id: "d1", name: "Laptop", status: "paired", online }) as CodeDeviceView;
const agent = (id: string, title: string, state: string) => ({
	id,
	title,
	state,
	workspaceId: "w1",
	updatedAt: new Date().toISOString(),
});
const mount = () => renderWithApp(AgentsStart, { onopenpanel: () => {} });

beforeEach(async () => {
	vi.clearAllMocks();
	codeTreeCache.trees = {};
	codeTreeCache.fetchedAt = {};
	codeDeviceList.devices = [device(true)];
	codeDeviceList.connectorsOnly = [];
	clearCloud();
	api.cloud.mockRejectedValue(new Error("no cloud here"));
	// What a re-read answers: the list as it stands, unless a test says otherwise.
	api.devices.mockImplementation(async () => ({
		devices: [...codeDeviceList.devices],
		connectorsOnly: [...codeDeviceList.connectorsOnly],
	}));
	api.workspaces.mockResolvedValue({
		workspaces: [{ id: "w1", name: "site", path: "/w/site", isGitRepo: false }],
	});
	api.agents.mockResolvedValue({
		agents: [
			agent("a1", "Ask me", "waiting-permission"),
			agent("a2", "Busy one", "running"),
			agent("a3", "Older one", "idle"),
		],
	});
	await page.viewport(390, 800);
});
afterEach(async () => {
	await unmountRendered();
	codeDeviceList.devices = [];
	codeDeviceList.connectorsOnly = [];
	codeTreeCache.trees = {};
});

describe("the Computers page", () => {
	it("says when a computer's own providers are held back, with the way for an administrator", async () => {
		const own = { ...device(true), policy: { workspaceRoots: [], allowFreeModels: false } };
		codeDeviceList.devices = [{ ...own, policy: { ...own.policy, ownModelsPaired: true } }];
		const show = (data: Record<string, unknown>) =>
			renderWithApp(AgentsStart, { onopenpanel: () => {} }, { page: { data } });
		const line = page.getByTestId("computer-own-models-off");
		await show({ codeOwnModels: false });
		await expect.element(line).toBeVisible();
		expect(line.getByRole("link").query()).toBeNull();
		await unmountRendered();
		await show({ codeOwnModels: false, gatewayIsAdmin: true });
		await expect
			.element(line.getByRole("link"))
			.toHaveAttribute("href", "/admin/agents#own-models");
		await unmountRendered();
		await show({ codeOwnModels: true });
		await expect.element(page.getByText("Laptop").first()).toBeVisible();
		expect(line.query()).toBeNull();
		await unmountRendered();
		// Used only for connectors: it runs no agents, so nothing is held back.
		codeDeviceList.connectorsOnly = codeDeviceList.devices;
		codeDeviceList.devices = [];
		await show({ codeOwnModels: false });
		await expect.element(page.getByText("Laptop").first()).toBeVisible();
		expect(line.query()).toBeNull();
		await unmountRendered();
		codeDeviceList.connectorsOnly = [];
		codeDeviceList.devices = [own as CodeDeviceView];
		await show({ codeOwnModels: false });
		await expect.element(page.getByText("Laptop").first()).toBeVisible();
		expect(line.query()).toBeNull();
	});

	it("shows a computer that waits for the user's Confirm, which confirms it", async () => {
		const waiting = { ...device(true), id: "d2", name: "New Mac", status: "pending" as const };
		codeDeviceList.devices = [waiting];
		const screen = await mount();
		await expect
			.element(screen.getByTestId("pending-computers"))
			.toMatchTextContent("Waiting for confirmation");
		await expect.element(screen.getByText("New Mac")).toBeVisible();
		await screen.getByRole("button", { name: "Confirm", exact: true }).click();
		expect(api.confirm).toHaveBeenCalledWith("d2");
	});

	const newMac = { ...device(true), id: "d2", name: "New Mac", status: "pending" as const };
	const rejectButton = { name: "Reject", exact: true };

	it("asks before it rejects a waiting computer", async () => {
		codeDeviceList.devices = [newMac];
		const screen = await mount();
		await screen.getByRole("button", rejectButton).click();
		const dialog = page.getByRole("dialog");
		await expect.element(dialog).toMatchTextContent("Reject this computer");
		await expect.element(dialog).toMatchTextContent("A rejected computer never pairs");
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect.element(dialog).not.toBeInTheDocument();
		expect(api.revoke).not.toHaveBeenCalled();

		await screen.getByRole("button", rejectButton).click();
		api.devices.mockResolvedValue({ devices: [] });
		await dialog.getByRole("button", { name: "Reject computer" }).click();
		await expect.element(dialog).not.toBeInTheDocument();
		expect(api.revoke).toHaveBeenCalledWith("d2", undefined);
		expect(screen.getByTestId("pending-computers").elements()).toHaveLength(0);
	});

	it("reads the list again when Confirm fails, and leaves no failure with nothing waiting", async () => {
		codeDeviceList.devices = [newMac];
		api.confirm.mockRejectedValueOnce(new Error("Not waiting any more"));
		let answer: (list: { devices: CodeDeviceView[] }) => void = () => {};
		api.devices.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		const screen = await mount();
		await screen.getByRole("button", { name: "Confirm", exact: true }).click();
		await expect
			.element(screen.getByTestId("pending-computers"))
			.toMatchTextContent("Not waiting any more");
		expect(api.devices).toHaveBeenCalled();
		answer({ devices: [] });
		await expect.element(screen.getByTestId("pending-computers")).not.toBeInTheDocument();
		// The failure is gone for good: a computer that waits later starts without it.
		codeDeviceList.devices = [newMac];
		await expect.element(screen.getByTestId("pending-computers")).toBeVisible();
		await expect.element(screen.getByText("Not waiting any more")).not.toBeInTheDocument();
	});

	it("reads the list again when Reject fails, and drops the question about a computer gone", async () => {
		codeDeviceList.devices = [newMac];
		api.revoke.mockRejectedValueOnce(new Error("Refused"));
		let answer: (list: { devices: CodeDeviceView[] }) => void = () => {};
		api.devices.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		const screen = await mount();
		await screen.getByRole("button", rejectButton).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("button", { name: "Reject computer" }).click();
		await expect.element(dialog).toMatchTextContent("Refused");
		expect(api.devices).toHaveBeenCalled();
		answer({ devices: [] });
		await expect.element(dialog).not.toBeInTheDocument();
	});

	it("says nothing of waiting computers when there are none", async () => {
		const screen = await mount();
		await expect.element(screen.getByTestId("agents-start")).toBeVisible();
		expect(screen.getByTestId("pending-computers").elements()).toHaveLength(0);
	});

	it("opens when a computer lists one session under two workspaces", async () => {
		const twice = agent("a1", "Listed twice", "idle");
		api.agents.mockResolvedValue({ agents: [twice, { ...twice, workspaceId: "w2" }] });
		const screen = await mount();
		await expect.element(screen.getByText("Listed twice")).toBeVisible();
		expect(screen.getByTestId("computer-session").elements()).toHaveLength(1);
	});

	it("lists what waits first, then each computer's sessions by workspace", async () => {
		const screen = await mount();
		await expect.element(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Computers");
		await expect.element(screen.getByTestId("agents-start-waiting")).toMatchTextContent("Ask me");
		await expect
			.element(screen.getByTestId("agents-start-waiting"))
			.toMatchTextContent(/Laptop · site/);
		const block = screen.getByTestId("computer-block");
		await expect.element(block).toMatchTextContent("Laptop");
		await expect.element(screen.getByTestId("computer-state")).toMatchTextContent("Online");
		await expect
			.element(block.getByRole("link", { name: "site" }))
			.toHaveAttribute("href", "/code?device=d1&ws=w1");
		const rows = screen.getByTestId("computer-session");
		await expect.element(rows.nth(0)).toBeVisible();
		await expect
			.element(block.getByRole("link", { name: /Ask me/ }))
			.toHaveAttribute("href", "/code?device=d1&ws=w1&agent=a1");
		await expect
			.element(block.getByRole("link", { name: /Ask me/ }))
			.toMatchTextContent("Needs you");
		await expect
			.element(block.getByRole("link", { name: /Busy one/ }))
			.toMatchTextContent("Working");
		await expect
			.element(screen.getByRole("button", { name: "New session", exact: true }))
			.toBeEnabled();
		await expect.element(screen.getByRole("button", { name: "New session in site" })).toBeVisible();
		await expect.element(screen.getByRole("button", { name: "Pair a computer" })).toBeVisible();
		expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
	});

	it("shows a workspace's three latest sessions and a way to the rest", async () => {
		api.agents.mockResolvedValue({
			agents: [1, 2, 3, 4, 5].map((n) => ({
				...agent(`a${n}`, `Session ${n}`, "idle"),
				updatedAt: new Date(Date.now() - n * 3_600_000).toISOString(),
			})),
		});
		const screen = await mount();
		await expect.element(screen.getByText("Session 1")).toBeVisible();
		expect(
			screen
				.getByTestId("computer-session")
				.elements()
				.map((row) => row.querySelector("span")?.textContent)
		).toEqual(["Session 1", "Session 2", "Session 3"]);
		await expect
			.element(screen.getByRole("link", { name: "All 5 sessions" }))
			.toHaveAttribute("href", "/code?device=d1&ws=w1");
	});

	it("never leaves a working or waiting session behind All sessions", async () => {
		api.agents.mockResolvedValue({
			agents: [1, 2, 3, 4, 5].map((n) => ({
				...agent(`a${n}`, `Session ${n}`, n === 5 ? "running" : "idle"),
				updatedAt: new Date(Date.now() - n * 3_600_000).toISOString(),
			})),
		});
		const screen = await mount();
		await expect.element(screen.getByRole("link", { name: /Session 5/ })).toBeVisible();
		expect(screen.getByTestId("computer-session").elements()).toHaveLength(4);
	});

	it("puts online computers first, those for connectors in one line, offline ones last and dimmed", async () => {
		const laptop = {
			...device(false),
			id: "d0",
			name: "Old laptop",
			lastSeenAt: new Date(Date.now() - 2 * 86_400_000),
		};
		codeDeviceList.devices = [laptop, device(true)];
		codeDeviceList.connectorsOnly = [{ ...device(true), id: "c1", name: "Office desktop" }];
		codeTreeCache.trees = {
			d0: {
				workspaces: [{ id: "w1", name: "old", path: "/old", isGitRepo: false }],
				agents: [agent("z1", "Last known", "waiting-permission")],
			},
		} as never;
		const screen = await mount();
		await expect.element(screen.getByText("Older one")).toBeVisible();
		const blocks = screen.getByTestId("computer-block").elements();
		expect(blocks.map((b) => b.querySelector("h2")?.textContent)).toEqual([
			"Laptop",
			"Office desktop",
			"Old laptop",
		]);
		const [, office, old] = blocks;
		expect(office.textContent).toContain("Online, connectors only");
		expect(office.querySelector('[data-testid="computer-workspace"]')).toBeNull();
		expect(office.querySelector("a")).toBeNull();
		expect(old.textContent).toContain("Offline, last seen 2d ago");
		expect(old.textContent).toContain("Last known");
		expect(old.querySelector('[data-testid="computer-head"]')?.className).toContain("opacity-60");
		expect(old.querySelector('[aria-label="New session in old"]')).toBeNull();
		// An offline computer's states are old news.
		expect(screen.getByTestId("agents-start-waiting").element().textContent).not.toContain(
			"Last known"
		);
		expect(api.agents).not.toHaveBeenCalledWith("c1");
	});

	it("offers each computer the same menu as the Computers tree", async () => {
		codeDeviceList.connectorsOnly = [{ ...device(true), id: "c1", name: "Office desktop" }];
		const screen = await mount();
		await screen.getByRole("button", { name: "Computer settings" }).first().click();
		await expect.element(page.getByRole("menuitem", { name: "Add workspace" })).toBeVisible();
		await expect.element(page.getByTestId("never-review")).toBeVisible();
		await page.getByRole("menuitem", { name: "Remove computer" }).click();
		const dialog = page.getByRole("dialog");
		await expect.element(dialog).toMatchTextContent("Remove this computer");
		await dialog.getByRole("button", { name: "Remove computer" }).click();
		await expect.element(dialog).not.toBeInTheDocument();
		expect(api.revoke).toHaveBeenCalledWith("d1", undefined);

		// A computer used only for connectors can only be removed.
		await screen.getByRole("button", { name: "Computer settings" }).last().click();
		await expect.element(page.getByRole("menuitem", { name: "Remove computer" })).toBeVisible();
		expect(page.getByRole("menuitem").elements()).toHaveLength(1);
	});

	it("offers each workspace the same menu as the Computers tree, and archives it", async () => {
		const site = { id: "w1", name: "site", path: "/w/site", isGitRepo: false };
		const repo = { id: "w2", name: "repo", path: "/w/repo", isGitRepo: true };
		api.workspaces.mockResolvedValue({ workspaces: [site, repo] });
		const screen = await mount();
		const menus = screen.getByRole("button", { name: "Workspace actions" });
		const items = () =>
			page
				.getByRole("menuitem")
				.elements()
				.map((item) => item.textContent?.trim());

		// Only a git repository can have a worktree.
		await menus.nth(1).click();
		await expect.element(page.getByTestId("workspace-path")).toMatchTextContent("/w/repo");
		expect(items()).toEqual(["New session", "Rename", "New worktree…", "Archive"]);
		await page.getByRole("menuitem", { name: "Rename" }).click();
		const dialog = page.getByRole("dialog");
		await expect.element(dialog.getByRole("textbox")).toHaveValue("repo");
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect.element(dialog).not.toBeInTheDocument();

		await menus.first().click();
		await expect.element(page.getByTestId("workspace-path")).toMatchTextContent("/w/site");
		expect(items()).toEqual(["New session", "Rename", "Archive"]);
		await page.getByRole("menuitem", { name: "Archive" }).click();
		await expect.element(dialog).toMatchTextContent("site");
		expect(api.archiveWorkspace).not.toHaveBeenCalled();

		api.workspaces.mockResolvedValue({ workspaces: [repo] });
		await dialog.getByRole("button", { name: "Archive workspace" }).click();
		await expect.element(dialog).not.toBeInTheDocument();
		expect(api.archiveWorkspace).toHaveBeenCalledWith("d1", "w1", {});
		await expect
			.element(screen.getByRole("link", { name: "site", exact: true }))
			.not.toBeInTheDocument();
		await expect.element(screen.getByRole("link", { name: "repo", exact: true })).toBeVisible();
	});

	it("offers each session the same menu as the sidebar, and archives it", async () => {
		const screen = await mount();
		const menus = screen
			.getByTestId("computer-workspaces")
			.getByRole("button", { name: "Session actions" });
		await expect.element(menus.nth(2)).toBeVisible();
		expect(menus.elements()).toHaveLength(3);

		await menus.nth(1).click();
		await expect.element(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
		const items = page.getByRole("menuitem").elements();
		expect(items.map((item) => item.textContent?.trim())).toEqual([
			"Permissions…",
			"Rename",
			"Archive",
			"Delete",
		]);
		await page.getByRole("menuitem", { name: "Rename" }).click();
		const dialog = page.getByRole("dialog");
		await expect.element(dialog.getByRole("textbox")).toHaveValue("Busy one");
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect.element(dialog).not.toBeInTheDocument();

		await menus.nth(1).click();
		await page.getByRole("menuitem", { name: "Archive" }).click();
		await expect.element(dialog).toMatchTextContent("Busy one");
		expect(api.archiveAgent).not.toHaveBeenCalled();
		api.agents.mockResolvedValue({ agents: [agent("a3", "Older one", "idle")] });
		await dialog.getByRole("button", { name: "Archive session" }).click();
		await expect.element(dialog).not.toBeInTheDocument();
		expect(api.archiveAgent).toHaveBeenCalledWith("d1", "a2");
		await expect.element(screen.getByText("Busy one")).not.toBeInTheDocument();
		expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
	});

	it("gives a session that waits a menu in each of its two rows, one open at a time", async () => {
		const screen = await mount();
		const waiting = screen
			.getByTestId("agents-start-waiting")
			.getByRole("button", { name: "Session actions" });
		await waiting.click();
		await expect.element(page.getByRole("menuitem", { name: "Delete" })).toBeVisible();
		expect(page.getByRole("menu").elements()).toHaveLength(1);
		await page.getByRole("menuitem", { name: "Delete" }).click();
		await expect.element(page.getByRole("dialog")).toMatchTextContent("Ask me");
	});

	it("does not reopen a session's menu by itself when its row goes and comes back", async () => {
		const screen = await mount();
		const waiting = screen.getByTestId("agents-start-waiting");
		await waiting.getByRole("button", { name: "Session actions" }).click();
		await expect.element(page.getByRole("menu")).toBeVisible();
		const tree = codeTreeCache.trees.d1;
		const withState = (state: string) =>
			({
				...tree,
				agents: tree.agents.map((a) => (a.id === "a1" ? { ...a, state } : a)),
			}) as typeof tree;
		codeTreeCache.trees = { d1: withState("idle") };
		await expect.element(waiting).not.toBeInTheDocument();
		await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
		codeTreeCache.trees = { d1: withState("waiting-permission") };
		await expect.element(waiting).toBeVisible();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(page.getByRole("menu").elements()).toHaveLength(0);
	});

	it.each(["agents-start-row", "computer-session"])(
		"opens a session's menu on a touch long press (%s)",
		async (row) => {
			const screen = await mount();
			const link = screen.getByTestId(row).first();
			await expect.element(link).toBeVisible();
			link
				.element()
				.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }));
			await expect.element(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();
			expect(page.getByRole("menu").elements()).toHaveLength(1);
		}
	);

	it("keeps the session menu on an offline computer, as the sidebar does", async () => {
		codeDeviceList.devices = [device(false)];
		codeTreeCache.trees = {
			d1: {
				workspaces: [{ id: "w1", name: "old", path: "/old", isGitRepo: false }],
				agents: [agent("z1", "Last known", "idle")],
			},
		} as never;
		const screen = await mount();
		await screen.getByRole("button", { name: "Session actions" }).click();
		await expect.element(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();
	});

	it.each([
		{ desktopApp: true as const, says: "This is the Cerea desktop app", again: "in the app" },
		{ desktopApp: undefined, says: "What it offers to your chats", again: "enroll it again" },
	])("says what removing a connectors computer ends (app: $desktopApp)", async (row) => {
		codeDeviceList.devices = [];
		codeDeviceList.connectorsOnly = [
			{ ...device(false), id: "c1", name: "Mac", desktopApp: row.desktopApp },
		];
		const screen = await mount();
		await screen.getByRole("button", { name: "Computer settings" }).click();
		await page.getByRole("menuitem", { name: "Remove computer" }).click();
		const dialog = page.getByRole("dialog");
		await expect.element(dialog).toMatchTextContent(row.says);
		await expect.element(dialog).toMatchTextContent(row.again);
		await expect.element(dialog).toMatchTextContent("shared folders, connectors or its browser");
		expect(dialog.element().textContent?.includes("desktop app")).toBe(row.desktopApp === true);
		// It runs no agent, so there is no session to lose.
		expect(dialog.element().textContent).not.toContain("coding sessions");
	});

	it("offers the update of an older galopin, which starts it on that computer", async () => {
		codeDeviceList.devices = [
			{
				...device(true),
				agentVersion: "0.1.0",
				agentUpgrade: { inPlace: true, reason: "systemd" },
			} as CodeDeviceView,
		];
		const screen = await mount();
		await screen.getByTestId("device-upgrade-button").click();
		await screen.getByTestId("device-upgrade-confirm-button").click();
		await vi.waitFor(() => expect(api.upgrade).toHaveBeenCalledWith("d1"));
	});

	it("offers no update to a current, a connectors-only or a removed computer", async () => {
		const old = { agentVersion: "0.1.0" };
		codeDeviceList.devices = [
			{ ...device(true), agentVersion: "999.0.0" } as CodeDeviceView,
			{ ...device(false), ...old, id: "d2", name: "Gone", reenroll: "revoked" } as CodeDeviceView,
		];
		codeDeviceList.connectorsOnly = [
			{ ...device(true), ...old, id: "d3", name: "Mail" } as CodeDeviceView,
		];
		const screen = await mount();
		await expect.element(screen.getByTestId("computer-block").nth(2)).toBeVisible();
		expect(screen.getByTestId("device-upgrade").elements()).toHaveLength(0);
	});

	it("does not dim how to update an offline computer", async () => {
		codeDeviceList.devices = [{ ...device(false), agentVersion: "0.1.0" } as CodeDeviceView];
		const screen = await mount();
		const card = screen.getByTestId("device-upgrade");
		await expect.element(card).toBeVisible();
		expect(card.element().closest(".opacity-60")).toBeNull();
		expect(card.element().querySelector("pre")?.textContent).toContain("--upgrade");
	});

	it("offers to add a workspace to a computer with none", async () => {
		api.workspaces.mockResolvedValue({ workspaces: [] });
		api.agents.mockResolvedValue({ agents: [] });
		const screen = await mount();
		await expect.element(screen.getByRole("button", { name: "Add workspace" })).toBeVisible();
	});

	it("says when every computer is offline, and offers no new session", async () => {
		codeDeviceList.devices = [device(false)];
		const screen = await mount();
		await expect.element(screen.getByTestId("agents-start-offline")).toBeVisible();
		await expect
			.element(screen.getByRole("button", { name: "New session", exact: true }))
			.toBeDisabled();
		await expect.element(screen.getByTestId("computer-state")).toMatchTextContent("Offline");
		expect(api.agents).not.toHaveBeenCalledWith("d1");
	});

	it("says when no computer could be read", async () => {
		api.agents.mockRejectedValue(new Error("down"));
		api.workspaces.mockRejectedValue(new Error("down"));
		const screen = await mount();
		await expect.element(screen.getByTestId("agents-start-unreachable")).toBeVisible();
	});

	it("says so on a computer whose last read failed, and offers no new session there", async () => {
		const desktop = { ...device(true), id: "d2", name: "Desktop" };
		const studio = { ...device(true), id: "d3", name: "Studio" };
		codeDeviceList.devices = [device(true), desktop, studio];
		// The desktop has rows from an earlier read; the studio was never read.
		codeTreeCache.trees = {
			d2: {
				workspaces: [{ id: "w2", name: "docs", path: "/w/docs", isGitRepo: false }],
				agents: [],
				off: true,
			},
		} as never;
		const answered = {
			workspaces: [{ id: "w1", name: "site", path: "/w/site", isGitRepo: false }],
		};
		api.workspaces.mockImplementation(async (id: string) => {
			if (id !== "d1") throw new Error("down");
			return answered;
		});
		api.agents.mockImplementation(async (id: string) => {
			if (id !== "d1") throw new Error("down");
			return { agents: [] };
		});
		const screen = await mount();
		await expect.element(screen.getByRole("button", { name: "New session in site" })).toBeVisible();
		await expect.element(screen.getByTestId("computer-read-failed").nth(1)).toBeVisible();
		const [laptop, cached, unread] = screen.getByTestId("computer-block").elements();
		expect(laptop.textContent).not.toContain("Could not read your sessions");
		expect(cached.textContent).toContain("Could not read your sessions");
		expect(cached.textContent).toContain("docs");
		expect(cached.querySelector('[aria-label="New session in docs"]')).toBeNull();
		expect(cached.querySelector('[aria-label="Workspace actions"]')).toBeNull();
		expect(laptop.querySelector('[aria-label="Workspace actions"]')).not.toBeNull();
		expect(unread.textContent).toContain("Could not read your sessions");
		expect(screen.getByTestId("agents-start-unreachable").elements()).toHaveLength(0);
	});

	it("leaves it to the page's line when no computer could be read", async () => {
		api.agents.mockRejectedValue(new Error("down"));
		api.workspaces.mockRejectedValue(new Error("down"));
		const screen = await mount();
		await expect.element(screen.getByTestId("agents-start-unreachable")).toBeVisible();
		expect(screen.getByTestId("computer-read-failed").elements()).toHaveLength(0);
	});

	it("does not dim a cloud environment, and says when its sign-in expired", async () => {
		codeDeviceList.devices = [
			{ ...device(true), cloudEnvironmentId: "env1", credentialState: "expired" },
		];
		const environment = {
			id: "env1",
			name: "Laptop",
			state: "stopped",
			stopped: "user",
			deviceId: "d1",
			createdAt: new Date().toISOString(),
			error: null,
		} as EnvironmentView;
		api.cloud.mockResolvedValue({
			enabled: true,
			reason: null,
			manager: { reachable: true, runscRegistered: true, ready: true },
			gatewayAccess: { available: true, reason: null },
			limit: 3,
			used: 1,
			environments: [environment],
		});
		const screen = await mount();
		const block = screen.getByTestId("computer-block");
		// The environment has been read once the dot shows its state.
		await expect
			.element(screen.getByTestId("computer-dot"))
			.toHaveAttribute("data-status", "offline");
		await expect.element(block).toMatchTextContent("credential expired");
		expect(block.element().querySelector(".opacity-60")).toBeNull();
	});

	it("tells nobody to install galopin in a cloud environment that could not be read", async () => {
		// The cloud read fails (the default here), beside a computer that does get the card.
		codeDeviceList.devices = [
			{ ...device(true), cloudEnvironmentId: "env1", agentVersion: "0.1.0" } as CodeDeviceView,
			{ ...device(true), id: "d2", name: "Desktop", agentVersion: "0.1.0" } as CodeDeviceView,
		];
		const screen = await mount();
		await expect.element(screen.getByTestId("device-upgrade")).toBeVisible();
		const [cloudBlock, desktop] = screen.getByTestId("computer-block").elements();
		expect(cloudBlock.querySelector('[data-testid="device-upgrade"]')).toBeNull();
		expect(desktop.querySelector('[data-testid="device-upgrade"]')).not.toBeNull();
	});

	it("offers a cloud environment its restart, never the install-it-yourself card", async () => {
		codeDeviceList.devices = [
			{ ...device(true), cloudEnvironmentId: "env1", agentVersion: "0.1.0" } as CodeDeviceView,
		];
		api.cloud.mockResolvedValue({
			enabled: true,
			reason: null,
			manager: { reachable: true, runscRegistered: true, ready: true },
			gatewayAccess: { available: true, reason: null },
			limit: 3,
			used: 1,
			environments: [
				{
					id: "env1",
					name: "Laptop",
					state: "ready",
					deviceId: "d1",
					createdAt: new Date().toISOString(),
					error: null,
					note: null,
					machine: { restartImage: { galopinVersion: "999.0.0", differsFromRunning: true } },
				} as unknown as EnvironmentView,
			],
		});
		const screen = await mount();
		await expect.element(screen.getByTestId("cloud-update")).toBeVisible();
		expect(screen.getByTestId("device-upgrade").elements()).toHaveLength(0);
	});

	it("lists a session under Waiting for you when its subagent asks", async () => {
		publishPending([{ deviceId: "d1", sessionId: "child", rootId: "a3" }]);
		const screen = await mount();
		await expect
			.element(screen.getByTestId("agents-start-waiting"))
			.toMatchTextContent("Older one");
		clearPending();
	});

	it("lists a session that carries no time, without one", async () => {
		api.agents.mockResolvedValue({
			agents: [{ ...agent("a1", "Untimed", "idle"), updatedAt: undefined }],
		});
		const screen = await mount();
		await expect.element(screen.getByTestId("computer-session")).toMatchTextContent("Untimed");
		expect(document.querySelector("time")).toBeNull();
	});

	it("shows a placeholder until the first read answers", async () => {
		api.agents.mockReturnValue(new Promise(() => {}));
		api.workspaces.mockReturnValue(new Promise(() => {}));
		const screen = await mount();
		await expect.element(screen.getByTestId("agents-start")).toBeVisible();
		await expect.element(screen.getByTestId("computer-block")).toBeVisible();
		expect(screen.getByTestId("computer-workspace").elements()).toHaveLength(0);
	});
});
