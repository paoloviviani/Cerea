import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page as browser, userEvent } from "vitest/browser";
import {
	appNavigation,
	renderWithApp,
	unmountRendered,
} from "#lib/components/__tests__/renderWithApp.ts";
import SidebarList from "./SidebarList.svelte";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { clearCodePanelCache, codeTreeCache } from "#lib/stores/codeTreeCache.svelte.ts";

/**
 * A session's row in the list carries the menu it has under Computers: the same items, the same
 * dialogs, the same calls and the same after-effects.
 */
const api = vi.hoisted(() => ({
	archiveAgent: vi.fn(async () => ({ ok: true })),
	deleteAgent: vi.fn(async () => ({ ok: true })),
	renameAgent: vi.fn(async () => ({ ok: true })),
	getPermissionRules: vi.fn(async () => ({
		mode: "ask",
		rules: [],
		savedApprovals: [],
		ceiling: {},
	})),
	listWorkspaces: vi.fn(),
	listAgents: vi.fn(),
}));
vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	...api,
}));
// No chat started any of these sessions.
vi.mock("#lib/stores/codeSessionChats.svelte.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/stores/codeSessionChats.svelte.ts")>()),
	isStandalone: () => true,
}));

const workspace = { id: "w1", name: "alpha", path: "/a", isGitRepo: false };
const session = (id: string) => ({
	id,
	workspaceId: "w1",
	title: `Agent ${id}`,
	provider: "opencode",
	state: "idle",
	updatedAt: new Date().toISOString(),
	modeId: null,
	modelId: null,
});

let listed = ["a1", "a2"];
beforeEach(() => {
	listed = ["a1", "a2"];
	clearCodePanelCache();
	for (const fn of Object.values(api)) fn.mockClear();
	api.listWorkspaces.mockImplementation(async () => ({ workspaces: [workspace] }));
	api.listAgents.mockImplementation(async () => ({ agents: listed.map(session) }));
	codeDeviceList.devices = [
		{ id: "d1", name: "Box d1", status: "paired", online: true },
	] as typeof codeDeviceList.devices;
	codeTreeCache.trees = {
		d1: { workspaces: [workspace], agents: listed.map(session) as never, off: false },
	};
	appNavigation().goto.mockClear();
});
afterEach(async () => {
	await unmountRendered();
	await browser.viewport(1200, 800);
});

function mount(data: Record<string, unknown> = {}, address = "/") {
	return renderWithApp(
		SidebarList,
		{
			conversations: [],
			hasMore: false,
			onloadmore: () => {},
			ondropout: () => {},
			titles: { today: "Today" },
			agentsOn: true,
		},
		{
			page: {
				data,
				url: new URL(`http://localhost:3000${address}`),
				route: { id: address.startsWith("/code") ? "/code" : "/" },
			},
		}
	);
}

const rowOf = (title: string) =>
	[...document.querySelectorAll<HTMLElement>('[data-testid="session-list-item"]')].find((row) =>
		row.textContent?.includes(title)
	);
const menuButton = (title: string) =>
	rowOf(title)?.querySelector<HTMLElement>('button[aria-label="Session actions"]') as HTMLElement;
const items = () =>
	[...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent?.trim());

async function choose(title: string, item: string) {
	await browser.elementLocator(menuButton(title)).click();
	await browser.getByRole("menuitem", { name: item }).click();
}
const confirm = (name: string) => browser.getByRole("button", { name, exact: true });

describe("a session's ⋯ menu in the sidebar's list", () => {
	it("offers what the row under Computers does, beside the link", async () => {
		await mount({ codeSchedulesEnabled: true });
		const button = menuButton("Agent a1");
		expect(button).toBeTruthy();
		expect(button.closest("a")).toBeNull();
		await browser.elementLocator(button).click();
		await vi.waitFor(() =>
			expect(items()).toEqual(["Schedule this…", "Permissions…", "Rename", "Archive", "Delete"])
		);
	});

	it("leaves out Schedule this… when schedules are off", async () => {
		await mount({ codeSchedulesEnabled: false });
		await browser.elementLocator(menuButton("Agent a1")).click();
		await vi.waitFor(() =>
			expect(items()).toEqual(["Permissions…", "Rename", "Archive", "Delete"])
		);
	});

	it("opens the editor prefilled for the session", async () => {
		await mount({ codeSchedulesEnabled: true });
		await choose("Agent a2", "Schedule this…");
		expect(appNavigation().goto).toHaveBeenCalledWith(
			"/tools/schedules?kind=agent&new=1&device=d1&ws=w1&agent=a2"
		);
	});

	it("opens that session's Permissions", async () => {
		await mount();
		await choose("Agent a2", "Permissions…");
		await expect.element(browser.getByRole("heading", { name: /^Permissions/ })).toBeVisible();
		expect(api.getPermissionRules).toHaveBeenCalledWith("d1", "a2");
	});

	it("renames the session and reads the computer again", async () => {
		await mount();
		await choose("Agent a1", "Rename");
		await browser.getByRole("textbox", { name: "Name" }).fill("Better name");
		await confirm("Rename").click();
		await vi.waitFor(() => expect(api.renameAgent).toHaveBeenCalledWith("d1", "a1", "Better name"));
		await vi.waitFor(() => expect(api.listAgents).toHaveBeenCalledWith("d1"));
	});

	for (const [item, action, fn] of [
		["Archive", "Archive session", "archiveAgent"],
		["Delete", "Delete session", "deleteAgent"],
	] as const) {
		it(`asks before ${item}, and leaves the open session's address`, async () => {
			await mount({}, "/code?device=d1&ws=w1&agent=a1");
			await choose("Agent a1", item);
			await expect.element(browser.getByRole("heading", { name: action })).toBeVisible();
			expect(api[fn]).not.toHaveBeenCalled();
			listed = ["a2"];
			await confirm(action).click();
			await vi.waitFor(() => expect(api[fn]).toHaveBeenCalledWith("d1", "a1"));
			await vi.waitFor(() => expect(rowOf("Agent a1")).toBeUndefined());
			expect(appNavigation().goto).toHaveBeenCalledWith("/code?device=d1&ws=w1", {
				reset: false,
			});
			await expect.element(browser.getByRole("dialog")).not.toBeInTheDocument();
		});
	}

	it("stays on the address when another session is removed", async () => {
		await mount({}, "/code?device=d1&ws=w1&agent=a1");
		await choose("Agent a2", "Delete");
		await confirm("Delete session").click();
		await vi.waitFor(() => expect(api.deleteAgent).toHaveBeenCalledWith("d1", "a2"));
		await expect.element(browser.getByRole("dialog")).not.toBeInTheDocument();
		expect(appNavigation().goto).not.toHaveBeenCalled();
	});

	it("keeps the question open when the row it came from goes", async () => {
		await mount();
		await choose("Agent a1", "Delete");
		codeTreeCache.trees.d1.agents = [session("a2")] as never;
		await vi.waitFor(() => expect(rowOf("Agent a1")).toBeUndefined());
		await confirm("Delete session").click();
		await vi.waitFor(() => expect(api.deleteAgent).toHaveBeenCalledWith("d1", "a1"));
	});

	it("a slow removal that was dismissed does not close the next dialog", async () => {
		let answer = () => {};
		api.deleteAgent.mockImplementationOnce(
			() => new Promise((resolve) => (answer = () => resolve({ ok: true })))
		);
		await mount();
		await choose("Agent a1", "Delete");
		await confirm("Delete session").click();
		await vi.waitFor(() => expect(api.deleteAgent).toHaveBeenCalled());
		await userEvent.keyboard("{Escape}");
		await expect.element(browser.getByRole("dialog")).not.toBeInTheDocument();
		await choose("Agent a2", "Rename");
		const name = browser.getByRole("textbox", { name: "Name" });
		await name.fill("Half typed");
		answer();
		await vi.waitFor(() => expect(api.listAgents).toHaveBeenCalledWith("d1"));
		await new Promise((resolve) => setTimeout(resolve, 100));
		await expect.element(name).toHaveValue("Half typed");
	});

	it("reads the computer again after a slow rename that was dismissed", async () => {
		let answer = () => {};
		api.renameAgent.mockImplementationOnce(
			() => new Promise((resolve) => (answer = () => resolve({ ok: true })))
		);
		await mount();
		await choose("Agent a1", "Rename");
		await browser.getByRole("textbox", { name: "Name" }).fill("Better name");
		await confirm("Rename").click();
		await vi.waitFor(() => expect(api.renameAgent).toHaveBeenCalled());
		await userEvent.keyboard("{Escape}");
		await expect.element(browser.getByRole("dialog")).not.toBeInTheDocument();
		api.listAgents.mockClear();
		answer();
		await vi.waitFor(() => expect(api.listAgents).toHaveBeenCalledWith("d1"));
	});

	it("asks once with the sidebar mounted twice", async () => {
		await mount();
		await mount();
		await choose("Agent a1", "Delete");
		await expect.element(browser.getByRole("dialog")).toBeVisible();
		expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
	});

	it("opens on a touch long press", async () => {
		await mount();
		rowOf("Agent a1")?.dispatchEvent(
			new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true })
		);
		await expect.element(browser.getByRole("menuitem", { name: "Rename" })).toBeVisible();
	});
});
