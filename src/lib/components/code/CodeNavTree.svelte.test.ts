import { describe, it, expect, vi, beforeEach } from "vitest";
import { flushSync } from "svelte";
import { userEvent } from "vitest/browser";
import { appNavigation, renderWithApp } from "#lib/components/__tests__/renderWithApp.ts";
import CodeNavTree from "./CodeNavTree.svelte";
import { livePage } from "./codeNavPage.svelte";
import { CODE_TREE_COLLAPSE_KEY } from "#lib/utils/codeTreeCollapse.ts";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { clearCodePanelCache } from "#lib/stores/codeTreeCache.svelte.ts";

/**
 * The daemon side is a fake; what is under test is the tree's own decisions:
 * which rows honour their collapse state, when navigation reveals a folded
 * row, and where the nesting guides are drawn.
 */
const apiMock = vi.hoisted(() => ({
	listDevices: vi.fn(),
	listWorkspaces: vi.fn(),
	listAgents: vi.fn(),
	getPermissionRules: vi.fn(),
	getDelegateProfiles: vi.fn(),
	listProviderModels: vi.fn(),
	listProviders: vi.fn(),
	createAgent: vi.fn(),
	archiveWorkspace: vi.fn(async () => {}),
	setNeverReview: vi.fn(async () => ({ neverReview: true })),
	setAgentUse: vi.fn(async () => ({ agentUse: false })),
}));

vi.mock("$app/state", async () => {
	const { livePage } = await import("./codeNavPage.svelte");
	return {
		page: livePage,
		navigating: { from: null, to: null, type: null, willUnload: false, delta: undefined },
		updated: { current: false, check: async () => false },
	};
});

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listDevices: apiMock.listDevices,
	listWorkspaces: apiMock.listWorkspaces,
	listAgents: apiMock.listAgents,
	getPermissionRules: apiMock.getPermissionRules,
	getDelegateProfiles: apiMock.getDelegateProfiles,
	listProviderModels: apiMock.listProviderModels,
	listProviders: apiMock.listProviders,
	createAgent: apiMock.createAgent,
	archiveWorkspace: apiMock.archiveWorkspace,
	setNeverReview: apiMock.setNeverReview,
	setAgentUse: apiMock.setAgentUse,
}));

function device(id: string, over: Record<string, unknown> = {}) {
	return { id, name: `Box ${id}`, status: "paired", online: true, ...over };
}
function agent(id: string, workspaceId: string) {
	return {
		id,
		workspaceId,
		title: `Agent ${id}`,
		provider: "opencode",
		state: "idle",
		updatedAt: "2026-09-30T00:00:00Z",
		modeId: null,
		modelId: null,
	};
}

const WORKSPACES: Record<string, unknown[]> = {
	d1: [{ id: "w1", name: "alpha", path: "/a", isGitRepo: false }],
	d2: [{ id: "w2", name: "beta", path: "/b", isGitRepo: false }],
};
const AGENTS: Record<string, unknown[]> = {
	d1: [agent("a1", "w1"), agent("a2", "w1")],
	d2: [agent("a3", "w2")],
};

function go(search: string) {
	livePage.url = new URL(`http://localhost:3000/code${search}`);
	flushSync();
}

function mount(devices = [device("d1"), device("d2")]) {
	apiMock.listDevices.mockResolvedValue({ devices });
	return renderWithApp(CodeNavTree);
}

function rails(screen: Awaited<ReturnType<typeof mount>>, kind: "device" | "workspace") {
	return screen.baseElement.querySelectorAll(`[data-testid="${kind}-rail"]`);
}

beforeEach(() => {
	localStorage.clear();
	clearCodePanelCache();
	codeDeviceList.devices = [];
	codeDeviceList.loading = true;
	livePage.url = new URL("http://localhost:3000/code");
	livePage.data = {};
	apiMock.setAgentUse.mockClear();
	apiMock.listDevices.mockReset();
	apiMock.listWorkspaces.mockReset().mockImplementation(async (id: string) => ({
		workspaces: WORKSPACES[id] ?? [],
	}));
	apiMock.listAgents.mockReset().mockImplementation(async (id: string) => ({
		agents: AGENTS[id] ?? [],
	}));
	apiMock.getPermissionRules.mockReset().mockRejectedValue({ status: 404 });
});

describe("CodeNavTree collapse", () => {
	it("folds the selected device and workspace, and navigation reveals them again", async () => {
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount();
		await expect.element(screen.getByText("Agent a1")).toBeVisible();

		await screen.getByRole("button", { name: "Collapse Box d1" }).click();
		await expect.element(screen.getByText("Agent a1")).not.toBeInTheDocument();
		await expect
			.element(screen.getByRole("button", { name: "Expand Box d1" }))
			.toHaveAttribute("aria-expanded", "false");

		// Somewhere else in the tree: the folded row is revealed, once.
		go("?device=d1&ws=w1&agent=a2");
		await expect.element(screen.getByText("Agent a2")).toBeVisible();
		await expect
			.element(screen.getByRole("button", { name: "Collapse Box d1" }))
			.toHaveAttribute("aria-expanded", "true");

		// ...and after that it is theirs to fold again.
		await screen.getByRole("button", { name: "Collapse alpha" }).click();
		await expect.element(screen.getByText("Agent a2")).not.toBeInTheDocument();
		await expect.element(screen.getByText("Agent a1")).not.toBeInTheDocument();
	});

	it("lists a workspace's most recent sessions, keeps a working one, and links the rest", async () => {
		const many = Array.from({ length: 300 }, (_, n) => ({
			...agent(`s${n}`, "w1"),
			updatedAt: new Date(Date.UTC(2026, 8, 1) - n * 60_000).toISOString(),
			...(n === 200 ? { state: "running" } : {}),
		}));
		apiMock.listAgents.mockImplementation(async () => ({ agents: many }));
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent s0", { exact: true })).toBeVisible();
		await expect.element(screen.getByText("Agent s200", { exact: true })).toBeVisible();
		expect(screen.getByTestId("session-row").elements()).toHaveLength(6);
		await expect
			.element(screen.getByRole("link", { name: "All 300 sessions" }))
			.toHaveAttribute("href", "/code?device=d1&ws=w1");
	});

	it("keeps a fold across a remount, the selection notwithstanding", async () => {
		go("?device=d1&ws=w1&agent=a1");
		const first = await mount();
		await expect.element(first.getByText("Agent a1")).toBeVisible();
		await first.getByRole("button", { name: "Collapse Box d1" }).click();
		expect(JSON.parse(localStorage.getItem(CODE_TREE_COLLAPSE_KEY) ?? "{}").devices).toEqual([
			"d1",
		]);
		first.unmount();

		const second = await mount();
		await expect
			.element(second.getByRole("button", { name: "Expand Box d1" }))
			.toHaveAttribute("aria-expanded", "false");
		await expect.element(second.getByText("Agent a1")).not.toBeInTheDocument();
	});

	it("tints a folded row that holds the selection", async () => {
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount();
		await expect.element(screen.getByText("Agent a1")).toBeVisible();
		const link = () => screen.getByRole("link", { name: "Box d1" }).element();
		// Expanded with an agent open: the agent carries the tint, not the device.
		expect(link().className).not.toContain("bg-sunken font-semibold");

		await screen.getByRole("button", { name: "Collapse alpha" }).click();
		const wsRow = screen.getByText("alpha").element().closest("a.flex");
		// Holds the selection, is not the selection: a lighter wash, not the
		// selected row's tint.
		expect(wsRow?.className).not.toContain("font-semibold");
		expect(wsRow?.className).toContain("bg-sunken");
		expect(wsRow?.hasAttribute("data-holds-selection")).toBe(true);

		await screen.getByRole("button", { name: "Collapse Box d1" }).click();
		// A machine row is always bold — the fold shows in the lighter wash
		// and the marker, not a lighter weight.
		expect(link().className).toContain("font-medium");
		expect(link().className).toContain("bg-sunken");
		expect(link().hasAttribute("data-holds-selection")).toBe(true);
	});

	it("gives the full tint to a row that is itself the selection", async () => {
		go("?device=d1&ws=w1");
		const screen = await mount();
		await expect.element(screen.getByText("alpha")).toBeVisible();
		const wsRow = screen.getByText("alpha").element().closest("a.flex");
		expect(wsRow?.className).toContain("bg-selected font-medium");
		expect(wsRow?.hasAttribute("data-holds-selection")).toBe(false);
	});
});

describe("CodeNavTree rails", () => {
	it("guides only the sessions under each workspace: machines carry no gutter", async () => {
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount([
			device("d1"),
			device("d2"),
			device("d3", { status: "pending" }),
			device("d4", { reenroll: "revoked" }),
		]);
		await expect.element(screen.getByText("Agent a1")).toBeVisible();
		await expect.element(screen.getByText("Agent a3")).toBeVisible();

		// d1 and d2 each: a device group and one workspace rail. The pending
		// and revoked rows have no subtree to guide. The device group shows
		// no border: workspaces start at the left edge and the vertical
		// space between machines keeps the groups apart.
		expect(rails(screen, "device")).toHaveLength(2);
		expect(rails(screen, "workspace")).toHaveLength(2);
		expect(rails(screen, "device")[0]?.className).not.toContain("border-l");
		expect(rails(screen, "workspace")[0]?.className).toContain("border-l");

		await screen.getByRole("button", { name: "Collapse alpha" }).click();
		expect(rails(screen, "workspace")).toHaveLength(1);

		await screen.getByRole("button", { name: "Collapse Box d2" }).click();
		expect(rails(screen, "device")).toHaveLength(1);
		expect(rails(screen, "workspace")).toHaveLength(0);
	});
});

describe("CodeNavTree nesting", () => {
	const reset = () => (AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")]);
	const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, " ").trim();
	const spawnedBy = (id: string, by: string) => ({
		...agent(id, "w1"),
		spawnedBy: { sessionId: by, title: `Agent ${by}` },
	});

	it("puts a subagent and a spawned session under their parent, in one connector group", async () => {
		AGENTS.d1 = [
			agent("a1", "w1"),
			{ ...agent("a2", "w1"), parentId: "a1" },
			spawnedBy("a3", "a1"),
			agent("a5", "w1"),
		];
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a3")).toBeVisible();

		const groups = screen.baseElement.querySelectorAll('[data-testid="session-children"]');
		expect(groups).toHaveLength(1);
		expect(groups[0]?.className).toContain("border-l");
		const group = groups[0] as HTMLElement;
		const kinds = [...group.querySelectorAll('[data-testid="session-row"]')].map((row) => [
			row.getAttribute("data-kind"),
			row.querySelector("a")?.getAttribute("title"),
		]);
		expect(kinds).toEqual([
			["subtask", "Agent a2"],
			["delegate", "Agent a3"],
		]);
		// The group hangs off a1's own block, inside the workspace's rail; a5 is
		// an ordinary top-level row beside it.
		expect(groups[0]?.closest('[data-testid="workspace-rail"]')).not.toBeNull();
		expect(groups[0]?.parentElement?.querySelector('a[title="Agent a1"]')).not.toBeNull();
		expect(groups[0]?.querySelector('a[title="Agent a5"]')).toBeNull();
		// Nesting replaces the badge and both provenance lines.
		for (const id of ["spawned-from", "subagent-from", "spawned-count", "subagent-badge"]) {
			expect(screen.baseElement.querySelectorAll(`[data-testid="${id}"]`)).toHaveLength(0);
		}
		// Subtask rows use the smaller type; delegates match a top-level row.
		expect(groups[0]?.querySelector('[data-kind="subtask"] a')?.className).toContain(
			"text-[0.8rem]"
		);
		reset();
	});

	it("shows two nested rows and '+N more', which opens the rest and closes again", async () => {
		AGENTS.d1 = [
			agent("a1", "w1"),
			spawnedBy("a2", "a1"),
			spawnedBy("a3", "a1"),
			spawnedBy("a4", "a1"),
			spawnedBy("a5", "a1"),
		];
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a3")).toBeVisible();
		const titles = () =>
			[...screen.baseElement.querySelectorAll('[data-testid="session-children"] a[title]')].map(
				(a) => a.getAttribute("title")
			);
		expect(titles()).toEqual(["Agent a2", "Agent a3"]);
		await expect.element(screen.getByTestId("children-more")).toMatchTextContent("+2 more");

		await screen.getByTestId("children-more").click();
		expect(titles()).toEqual(["Agent a2", "Agent a3", "Agent a4", "Agent a5"]);
		await expect.element(screen.getByTestId("children-more")).toMatchTextContent("Show fewer");

		await screen.getByTestId("children-more").click();
		expect(titles()).toEqual(["Agent a2", "Agent a3"]);
		reset();
	});

	it("shows exactly two without a '+N more', and keeps a hidden child that is the open session", async () => {
		AGENTS.d1 = [agent("a1", "w1"), spawnedBy("a2", "a1"), spawnedBy("a3", "a1")];
		go("");
		const first = await mount([device("d1")]);
		await expect.element(first.getByText("Agent a3")).toBeVisible();
		expect(first.getByTestId("children-more").elements()).toHaveLength(0);
		first.unmount();

		AGENTS.d1 = [
			agent("a1", "w1"),
			spawnedBy("a2", "a1"),
			spawnedBy("a3", "a1"),
			spawnedBy("a4", "a1"),
			spawnedBy("a5", "a1"),
		];
		go("?device=d1&ws=w1&agent=a5");
		const second = await mount([device("d1")]);
		await expect.element(second.getByText("Agent a5")).toBeVisible();
		// a4 stays folded; a5, the open session, is shown though it is the fourth.
		expect(second.baseElement.querySelector('a[title="Agent a4"]')).toBeNull();
		await expect.element(second.getByTestId("children-more")).toMatchTextContent("+1 more");
		reset();
	});

	it("keeps a subagent whose parent is in another workspace top-level, with its 'from' line", async () => {
		WORKSPACES.d1 = [
			{ id: "w1", name: "alpha", path: "/a", isGitRepo: false },
			{ id: "w3", name: "gamma", path: "/g", isGitRepo: false },
		];
		AGENTS.d1 = [agent("a1", "w1"), { ...agent("a2", "w3"), parentId: "a1" }];
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a2")).toBeVisible();
		expect(screen.baseElement.querySelectorAll('[data-testid="session-children"]')).toHaveLength(0);
		const from = screen.baseElement.querySelectorAll('[data-testid="subagent-from"]');
		expect(from).toHaveLength(1);
		expect(text(from[0])).toBe("↳ from Agent a1 · alpha");
		WORKSPACES.d1 = [{ id: "w1", name: "alpha", path: "/a", isGitRepo: false }];
		reset();
	});

	it("says who spawned a session whose spawner is gone, and labels it as such", async () => {
		AGENTS.d1 = [
			{ ...agent("a4", "w1"), spawnedBy: { sessionId: "gone", title: "Old planner" } },
			agent("a2", "w1"),
		];
		go("?device=d1&ws=w1&agent=a2");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a4")).toBeVisible();
		const froms = [...screen.baseElement.querySelectorAll('[data-testid="spawned-from"]')];
		expect(froms.map(text)).toEqual(["spawned by Old planner (gone)"]);
		expect(froms[0]?.tagName).toBe("P");
		expect(froms[0]?.className).toContain("text-ink-faint");
		expect(screen.baseElement.querySelectorAll('[data-testid="session-children"]')).toHaveLength(0);
		reset();
	});

	it("labels a subagent whose turn a Stop cut short as cancelled, not finished", async () => {
		AGENTS.d1 = [
			agent("a1", "w1"),
			{ ...agent("a2", "w1"), parentId: "a1", cancelled: true },
			{ ...agent("a3", "w1"), parentId: "a1" },
		];
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a2")).toBeVisible();
		const chips = [...screen.baseElement.querySelectorAll('[data-testid="subagent-cancelled"]')];
		expect(chips.map(text)).toEqual(["cancelled"]);
		reset();
	});

	it("flattens a two-level spawn chain under its first spawner, in chain order", async () => {
		AGENTS.d1 = [
			agent("a1", "w1"),
			agent("a5", "w1"),
			spawnedBy("a3", "a2"),
			spawnedBy("a2", "a1"),
		];
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a3")).toBeVisible();
		const rail = screen.baseElement.querySelector('[data-testid="workspace-rail"]');
		const order = [...(rail?.querySelectorAll("a[title]") ?? [])].map((a) =>
			a.getAttribute("title")
		);
		expect(order).toEqual(["Agent a1", "Agent a2", "Agent a3", "Agent a5"]);
		// One connector group, both rows in it at the same step: no staircase.
		const groups = rail?.querySelectorAll('[data-testid="session-children"]');
		expect(groups).toHaveLength(1);
		expect(groups?.[0]?.querySelectorAll('[data-testid="session-row"]')).toHaveLength(2);
		reset();
	});

	it("keeps spawned sessions when subagents are hidden", async () => {
		AGENTS.d1 = [
			agent("a1", "w1"),
			{ ...agent("a2", "w1"), parentId: "a1" },
			spawnedBy("a3", "a1"),
		];
		localStorage.setItem("code.showSubagents", "false");
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a3")).toBeVisible();
		expect(screen.baseElement.querySelector('a[title="Agent a2"]')).toBeNull();
		expect(screen.baseElement.querySelector('a[title="Agent a3"]')).not.toBeNull();
		reset();
	});
});

describe("CodeNavTree machine rows", () => {
	const names = (screen: Awaited<ReturnType<typeof mount>>) =>
		[...screen.baseElement.querySelectorAll('[data-testid="device-row"] a')].map((a) =>
			a.getAttribute("title")
		);

	it("puts the status dot before the name, with no computer icon", async () => {
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		const link = screen.baseElement.querySelector('[data-testid="device-row"] a') as HTMLElement;
		const kids = [...link.children];
		expect(kids[0]?.getAttribute("data-testid")).toBe("device-status");
		expect(kids[0]?.getAttribute("title")).toBe("Connected");
		expect(kids[1]?.textContent).toContain("Box d1");
		expect(link.querySelector("svg")).toBeNull();
	});

	it("shows a dot, not an 'online' pill: filled when connected, hollow when not", async () => {
		go("");
		const screen = await mount([device("d1"), device("d2", { online: false })]);
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		const dots = [...screen.baseElement.querySelectorAll('[data-testid="device-status"]')];
		expect(dots.map((d) => d.getAttribute("data-status"))).toEqual(["online", "offline"]);
		expect(dots[0]?.className).toContain("bg-ok");
		expect(dots[1]?.className).toContain("border");
		expect(dots[1]?.className).not.toContain("bg-ok");
		expect(dots.map((d) => d.getAttribute("aria-label"))).toEqual(["Connected", "Not connected"]);
		expect(screen.getByText("online", { exact: true }).elements()).toHaveLength(0);
		expect(screen.getByText("offline", { exact: true }).elements()).toHaveLength(1);
	});

	it("never says Offline under the green dot of a computer whose read failed", async () => {
		go("?device=d1");
		apiMock.listWorkspaces.mockRejectedValue(new Error("down"));
		apiMock.listAgents.mockRejectedValue(new Error("down"));
		const screen = await mount([device("d1"), device("d2", { online: false })]);
		await expect
			.element(screen.getByText("Could not read your sessions. Trying again."))
			.toBeVisible();
		const rail = screen.getByTestId("device-rail").first().element();
		expect(rail.textContent).not.toContain("Offline");
	});

	it("sorts offline machines to the bottom, dimmed, with when they were last seen", async () => {
		go("");
		const threeHoursAgo = new Date(Date.now() - 3 * 3600_000 - 60_000).toISOString();
		const screen = await mount([
			device("d1", { online: false, lastSeenAt: threeHoursAgo }),
			device("d2"),
			device("d3", { online: false }),
			device("d4"),
		]);
		await expect.element(screen.getByText("Box d2")).toBeVisible();
		expect(names(screen)).toEqual(["Box d2", "Box d4", "Box d1", "Box d3"]);
		const rows = [...screen.baseElement.querySelectorAll('[data-testid="device-row"]')];
		expect(rows.map((r) => r.className.includes("opacity-60"))).toEqual([false, false, true, true]);
		const since = [...screen.baseElement.querySelectorAll('[data-testid="offline-since"]')];
		expect(since.map((s) => s.textContent?.trim())).toEqual(["offline 3h", "offline"]);
	});

	it("keeps a pill only for the states that need words", async () => {
		go("");
		const screen = await mount([
			device("d1", { credentialState: "expired" }),
			device("d2", { status: "pending" }),
			device("d3", { reenroll: "revoked" }),
		]);
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		await expect.element(screen.getByText("credential expired", { exact: true })).toBeVisible();
		await expect.element(screen.getByText("pending approval", { exact: true })).toBeVisible();
		await expect.element(screen.getByText("access revoked", { exact: true })).toBeVisible();
		// A pending machine keeps its two decisions on the row.
		await expect
			.element(screen.getByRole("button", { name: "Confirm this computer" }))
			.toBeVisible();
		await expect
			.element(screen.getByRole("button", { name: "Reject this computer" }))
			.toBeVisible();
	});

	it("holds every machine action in one ⋯ menu, Remove last and destructive, and no trash on the row", async () => {
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		expect(screen.getByTitle("Remove this pairing").elements()).toHaveLength(0);
		expect(screen.getByRole("button", { name: "Computer settings" }).elements()).toHaveLength(1);

		await screen.getByRole("button", { name: "Computer settings" }).click();
		await expect.element(screen.getByRole("menuitem", { name: "Remove computer" })).toBeVisible();
		const items = [...document.querySelectorAll('[role="menuitem"]')];
		expect(items.map((i) => i.textContent?.trim())).toEqual([
			"Add workspace",
			"Profiles",
			"Remove computer",
		]);
		expect(items[2]?.className).toContain("text-danger");
		expect(items[0]?.className).not.toContain("text-danger");

		// Still confirms before anything is removed.
		await screen.getByRole("menuitem", { name: "Remove computer" }).click();
		await expect.element(screen.getByRole("dialog")).toBeVisible();
		await expect.element(screen.getByRole("button", { name: "Remove computer" })).toBeVisible();
	});

	describe("stop using for agents", () => {
		const open = async (data: Record<string, unknown>, over: Record<string, unknown> = {}) => {
			go("");
			livePage.data = { ...livePage.data, ...data };
			const screen = await mount([device("d1", over)]);
			await expect.element(screen.getByText("Box d1")).toBeVisible();
			await screen.getByRole("button", { name: "Computer settings" }).click();
			return screen;
		};
		const items = () =>
			[...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent?.trim());

		it("asks first, saying what stops and what keeps working, then switches agents off", async () => {
			const screen = await open({ localConnectorsEnabled: true });
			await screen.getByRole("menuitem", { name: "Stop using for agents" }).click();
			await expect.element(screen.getByRole("dialog")).toBeVisible();
			const dialog = document.querySelector('[role="dialog"]')?.textContent ?? "";
			expect(dialog).toContain("schedules are switched off");
			expect(dialog).toContain("Its connectors keep working");
			expect(dialog).toContain("Resources → Local connectors");
			expect(apiMock.setAgentUse).not.toHaveBeenCalled();
			apiMock.listDevices.mockResolvedValue({ devices: [] });
			await screen.getByRole("button", { name: "Stop using for agents" }).click();
			await vi.waitFor(() => expect(apiMock.setAgentUse).toHaveBeenCalledWith("d1", false));
			await expect.element(screen.getByText("Box d1")).not.toBeInTheDocument();
		});

		it.each([
			["local connectors are off", { localConnectorsEnabled: false }, {}],
			[
				"the user may not use connectors",
				{ localConnectorsEnabled: true, localConnectorsDenied: "not_granted" },
				{},
			],
			["it is a cloud environment", { localConnectorsEnabled: true }, { cloudEnvironmentId: "c1" }],
		])("is not offered when %s", async (_why, data, over) => {
			await open(data, over);
			expect(items()).not.toContain("Stop using for agents");
		});
	});

	it("offers Add workspace from the menu, and not while the machine is offline", async () => {
		go("");
		const screen = await mount([device("d1"), device("d2", { online: false })]);
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		await screen.getByRole("button", { name: "Computer settings" }).first().click();
		await screen.getByRole("menuitem", { name: "Add workspace" }).click();
		await expect.element(screen.getByRole("dialog")).toBeVisible();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();

		await screen.getByRole("button", { name: "Computer settings" }).nth(1).click();
		await expect
			.element(screen.getByRole("menuitem", { name: "Add workspace" }))
			.toHaveAttribute("data-disabled");
	});

	it("groups each machine's header as a heading, without a band; its workspaces stay outside it", async () => {
		go("");
		const screen = await mount([device("d1"), device("d2", { status: "pending" })]);
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		const bands = [...screen.baseElement.querySelectorAll('[data-testid="device-band"]')];
		expect(bands).toHaveLength(2);
		for (const band of bands) {
			expect(band.className).not.toContain("bg-band");
			expect(band.className).not.toContain("-mx-2");
			expect(band.querySelector('[data-testid="device-row"]')).not.toBeNull();
		}
		await expect.element(screen.getByText("alpha")).toBeVisible();
		expect(bands[0]?.contains(screen.getByText("alpha").element())).toBe(false);
		expect(
			bands[0]?.contains(screen.getByRole("button", { name: "Collapse Box d1" }).element())
		).toBe(true);
		// a pending machine's approval controls are in its band too
		expect(bands[1]?.querySelector('button[aria-label="Confirm this computer"]')).not.toBeNull();
	});

	it("labels the desktop app's computer and offers its details in the menu", async () => {
		go("");
		const screen = await mount([
			device("d1", {
				agentRunMode: "terminal",
				agentUpgrade: { inPlace: false, reason: "desktop_app" },
			}),
		]);
		await expect.element(screen.getByTestId("device-run-mode")).toMatchTextContent("Desktop app");
		await screen.getByRole("button", { name: "Computer settings" }).click();
		await screen.getByRole("menuitem", { name: "How it runs…" }).click();
		await expect.element(screen.getByText(/quit the app or press Stop/)).toBeVisible();
	});

	it("labels a service machine in the band, and moves the details into the menu", async () => {
		go("");
		const screen = await mount([
			device("d1", { agentRunMode: "service" }),
			device("d2"),
			device("d3", { agentRunMode: "mac_app" }),
		]);
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		const labels = [...screen.baseElement.querySelectorAll('[data-testid="device-run-mode"]')];
		expect(labels).toHaveLength(2); // none on the plain machine
		const band = screen.baseElement.querySelectorAll('[data-testid="device-band"]')[0];
		expect(band?.contains(labels[0] as Node)).toBe(true);
		expect(labels[0]?.textContent).toContain("service");
		expect(labels[0]?.textContent).toContain("Runs as a service");
		expect(labels[1]?.className).toContain("warn");
		// the disclosure is gone
		expect(screen.baseElement.querySelector("details")).toBeNull();
		await expect.element(screen.getByText("galopin service uninstall")).not.toBeInTheDocument();

		await screen.getByRole("button", { name: "Computer settings" }).first().click();
		await screen.getByRole("menuitem", { name: "How it runs…" }).click();
		await expect.element(screen.getByRole("dialog")).toBeVisible();
		await expect.element(screen.getByText(/galopin service uninstall/)).toBeVisible();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();

		// a machine with no run mode has no such menu item
		await screen.getByRole("button", { name: "Computer settings" }).nth(1).click();
		expect(screen.getByRole("menuitem", { name: "How it runs…" }).elements()).toHaveLength(0);
	});

	it("gives a revoked machine a menu with Remove alone", async () => {
		go("");
		const screen = await mount([device("d3", { reenroll: "revoked" })]);
		await expect.element(screen.getByText("Box d3")).toBeVisible();
		await screen.getByRole("button", { name: "Computer settings" }).click();
		const items = [...document.querySelectorAll('[role="menuitem"]')];
		expect(items.map((i) => i.textContent?.trim())).toEqual(["Remove"]);
	});

	it("names no billing group in the enroll-again command, so the computer keeps its own", async () => {
		go("");
		const screen = await mount([device("d3", { reenroll: "revoked" })]);
		await expect.element(screen.getByText(/galopin enroll/)).toBeVisible();
		const command = screen.getByText(/galopin enroll/).element().textContent ?? "";
		expect(command).toContain("--cerea");
		expect(command).not.toContain("group");
	});
});

describe("CodeNavTree workspace rows", () => {
	it("an empty workspace offers Create session in its rail, one with sessions does not", async () => {
		apiMock.listAgents.mockImplementation(async (id: string) => ({
			agents: id === "d2" ? [] : (AGENTS[id] ?? []),
		}));
		// another computer is open: the dialog must still be for the one pressed
		go("?device=d1&ws=w1");
		apiMock.listProviders.mockReset().mockResolvedValue({
			providers: [{ id: "opencode", available: true }],
		});
		apiMock.listProviderModels.mockReset().mockResolvedValue({ models: [] });
		const screen = await mount();
		const create = screen.getByRole("button", { name: "Create session" });
		await expect.element(create).toBeVisible();
		await expect.element(screen.getByText("Agent a1")).toBeVisible();
		expect(create.elements()).toHaveLength(1);
		const rail = create.element().closest('[data-testid="workspace-rail"]');
		expect(rail?.parentElement?.textContent).toContain("beta");
		// its label starts where a session's row does
		const left = (el: Element) => Math.round(el.getBoundingClientRect().left);
		const session = screen.getByText("Agent a1").element().closest("a") as Element;
		expect(left(create.element())).toBe(left(session));
		await create.click();
		await expect.element(screen.getByRole("dialog")).toBeVisible();
		await vi.waitFor(() => expect(apiMock.listProviderModels).toHaveBeenCalled());
		expect(apiMock.listProviderModels.mock.calls[0]?.[0]).toBe("d2");
		expect(apiMock.listProviderModels.mock.calls[0]?.[2]).toBe("w2");
	});

	it("a workspace row links to its screen, with no session in the address", async () => {
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("alpha")).toBeVisible();
		const link = screen.getByText("alpha").element().closest("a");
		expect(link?.getAttribute("href")).toContain("/code?device=d1&ws=w1");
		expect(link?.getAttribute("href")).not.toContain("agent=");
	});

	it("shows the folder's name, with the full path as its tooltip and the menu's first line", async () => {
		WORKSPACES.d1 = [
			{
				id: "w1",
				name: "/home/paolo/repos/cloud_sync",
				path: "/home/paolo/repos/cloud_sync",
				isGitRepo: false,
			},
			{ id: "w2", name: "Home - this deployment", path: "/srv/home", isGitRepo: false },
		];
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("cloud_sync", { exact: true })).toBeVisible();
		expect(screen.baseElement.textContent).not.toContain("/home/paolo/repos");
		const row = screen.getByText("cloud_sync", { exact: true }).element().closest("a.flex");
		expect(row?.getAttribute("title")).toBe("/home/paolo/repos/cloud_sync");
		// A name someone chose is kept.
		await expect.element(screen.getByText("Home - this deployment")).toBeVisible();

		await screen.getByRole("button", { name: "Workspace actions" }).first().click();
		const path = document.querySelector('[data-testid="workspace-path"]');
		expect(path?.textContent?.trim()).toBe("/home/paolo/repos/cloud_sync");
		// Not an action: the first menuitem is the first action after it.
		expect(path?.getAttribute("role")).not.toBe("menuitem");
		const items = [...document.querySelectorAll('[role="menuitem"]')];
		expect(items.map((i) => i.textContent?.trim())).toEqual(["New session", "Rename", "Archive"]);
		WORKSPACES.d1 = [{ id: "w1", name: "alpha", path: "/a", isGitRepo: false }];
	});

	it("keeps ＋ as the visible way to start a session, and the menu has it too", async () => {
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("alpha")).toBeVisible();
		await screen.getByRole("button", { name: "Start a session in this workspace" }).click();
		await expect.element(screen.getByRole("dialog")).toBeVisible();
	});
});

describe("CodeNavTree workspace dialogs", () => {
	it("opens a session made after its dialog was dismissed, and leaves the next dialog open", async () => {
		apiMock.listProviders.mockReset().mockResolvedValue({
			providers: [{ id: "opencode", available: true }],
		});
		apiMock.listProviderModels.mockReset().mockResolvedValue({ models: [] });
		let created: (agent: unknown) => void = () => {};
		apiMock.createAgent.mockReset().mockReturnValue(new Promise((resolve) => (created = resolve)));
		go("");
		const screen = await mount();
		await expect.element(screen.getByText("beta")).toBeVisible();
		await screen.getByRole("button", { name: "Start a session in this workspace" }).first().click();
		const dialog = screen.getByRole("dialog");
		await dialog.getByRole("button", { name: "Start session", exact: true }).click();
		await vi.waitFor(() => expect(apiMock.createAgent).toHaveBeenCalled());
		await userEvent.keyboard("{Escape}");
		await expect.element(dialog).not.toBeInTheDocument();

		await screen.getByRole("button", { name: "Workspace actions" }).last().click();
		await screen.getByRole("menuitem", { name: "Rename" }).click();
		await expect.element(dialog.getByRole("textbox")).toHaveValue("beta");
		appNavigation().goto.mockClear();
		created({ agent: agent("new", "w1") });
		await vi.waitFor(() => expect(appNavigation().goto).toHaveBeenCalled());
		expect(appNavigation().goto).toHaveBeenCalledWith("/code?device=d1&ws=w1&agent=new", {
			reset: false,
		});
		await expect.element(dialog.getByRole("textbox")).toHaveValue("beta");
	});

	it("archives the workspace of the open session with its worktree, and leaves its address", async () => {
		WORKSPACES.d1 = [
			{ id: "w1", name: "alpha", path: "/a", isGitRepo: true, worktreeOf: "w0", branch: "x" },
		];
		go("?device=d1&agent=a1");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a1")).toBeVisible();
		await screen.getByRole("button", { name: "Workspace actions" }).click();
		await screen.getByRole("menuitem", { name: "Archive" }).click();
		const dialog = screen.getByRole("dialog");
		await dialog.getByRole("checkbox").click();
		appNavigation().goto.mockClear();
		await dialog.getByRole("button", { name: "Archive workspace" }).click();
		await expect.element(dialog).not.toBeInTheDocument();
		expect(apiMock.archiveWorkspace).toHaveBeenCalledWith("d1", "w1", { removeWorktree: true });
		expect(appNavigation().goto).toHaveBeenCalledWith("/code?device=d1", { reset: false });
		WORKSPACES.d1 = [{ id: "w1", name: "alpha", path: "/a", isGitRepo: false }];
	});
});

describe("CodeNavTree session state", () => {
	const row = (screen: Awaited<ReturnType<typeof mount>>, id: string) =>
		screen.baseElement.querySelector(`a[title="Agent ${id}"]`) as HTMLElement;

	it("marks running and needs-you in words, error as an icon, and idle as nothing", async () => {
		AGENTS.d1 = [
			{ ...agent("a1", "w1"), state: "running" },
			{ ...agent("a2", "w1"), state: "waiting-permission" },
			{ ...agent("a3", "w1"), state: "error" },
			{ ...agent("a4", "w1"), state: "idle" },
			{ ...agent("a5", "w1"), state: "done" },
		];
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a5")).toBeVisible();
		const state = (id: string) => row(screen, id).querySelector("[data-state]");
		expect(state("a1")?.getAttribute("data-state")).toBe("running");
		expect(state("a1")?.querySelector("svg")?.getAttribute("class")).toContain("animate-spin");
		expect(state("a1")?.textContent?.trim()).toBe("Working");
		expect(state("a2")?.getAttribute("data-state")).toBe("needs-you");
		expect(state("a2")?.className).toContain("text-warn");
		expect(state("a2")?.textContent?.trim()).toBe("Needs you");
		expect(state("a2")?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
		expect(state("a3")?.getAttribute("data-state")).toBe("error");
		expect(state("a3")?.textContent?.trim()).toBe("Failed");
		expect(state("a4")).toBeNull();
		expect(state("a5")).toBeNull();
		// The old status dot is gone.
		expect(row(screen, "a4").querySelector(".rounded-full")).toBeNull();
		AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")];
	});

	it("shows the mark instead of the age on a top-level row, and keeps icons on nested rows", async () => {
		const updatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
		AGENTS.d1 = [
			{ ...agent("a1", "w1"), state: "running", updatedAt },
			{ ...agent("a2", "w1"), parentId: "a1", state: "running", updatedAt },
		];
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a2")).toBeVisible();
		expect(row(screen, "a1").querySelector('[data-testid="session-age"]')).toBeNull();
		expect(row(screen, "a1").textContent).toContain("Working");
		expect(row(screen, "a2").querySelector('[data-testid="session-age"]')).not.toBeNull();
		expect(row(screen, "a2").querySelector("[data-state] .sr-only")).not.toBeNull();
		AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")];
	});

	it("marks a session working while its commands or subagents run, a subagent's row too", async () => {
		AGENTS.d1 = [
			{ ...agent("a1", "w1"), background: { running: 1, persistent: 0 } },
			{ ...agent("a2", "w1"), background: { running: 0, persistent: 2 } },
			{ ...agent("a3", "w1"), childSummary: { children: 1, running: 1, waiting: 0 } },
			{
				...agent("a4", "w1"),
				parentId: "a3",
				cancelled: true,
				background: { running: 1, persistent: 0 },
			},
		];
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a4")).toBeVisible();
		const state = (id: string) =>
			row(screen, id).querySelector("[data-state]")?.getAttribute("data-state");
		expect(row(screen, "a1").textContent).toContain("Working");
		expect(state("a2")).toBeUndefined();
		expect(row(screen, "a3").textContent).toContain("Working");
		expect(state("a4")).toBe("running");
		AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")];
	});

	it("marks a parent amber while one of its subagents waits", async () => {
		AGENTS.d1 = [
			agent("a1", "w1"),
			{ ...agent("a2", "w1"), parentId: "a1", state: "waiting-permission" },
		];
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a2")).toBeVisible();
		expect(row(screen, "a1").querySelector("[data-state]")?.getAttribute("data-state")).toBe(
			"needs-you"
		);
		AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")];
	});

	it("right-aligns a compact time of last activity, and leaves it out under a minute", async () => {
		AGENTS.d1 = [
			{ ...agent("a1", "w1"), updatedAt: new Date(Date.now() - 2 * 3600_000 - 5000).toISOString() },
			{ ...agent("a2", "w1"), updatedAt: new Date(Date.now() - 10_000).toISOString() },
		];
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a2")).toBeVisible();
		expect(row(screen, "a1").querySelector('[data-testid="session-age"]')?.textContent).toBe("2h");
		expect(row(screen, "a2").querySelector('[data-testid="session-age"]')).toBeNull();
		AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")];
	});
});

describe("CodeNavTree row actions", () => {
	const opacity = (el: Element | null | undefined) => (el ? getComputedStyle(el).opacity : "");

	it("reveals ＋ and ⋯ on hover and keyboard focus within the row, on a pointer that hovers", async () => {
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a1", { exact: true })).toBeVisible();
		const rowEl = screen.baseElement.querySelector('[data-testid="session-row"]') as HTMLElement;
		const kebab = rowEl.querySelector(".nav-reveal");
		expect(kebab?.getAttribute("aria-label")).toBe("Session actions");
		expect(opacity(kebab)).toBe("0");

		(rowEl.querySelector("a") as HTMLElement).focus();
		expect(opacity(kebab)).toBe("1");
		(document.activeElement as HTMLElement).blur();
		expect(opacity(kebab)).toBe("0");

		// The machine and workspace rows carry both, tagged for the touch rule.
		const device0 = screen.baseElement.querySelector('[data-testid="device-row"]') as HTMLElement;
		expect(device0.querySelectorAll(".nav-reveal.nav-plus")).toHaveLength(1);
		expect(device0.querySelectorAll(".nav-kebab")).toHaveLength(1);
		// Icon-only buttons are named.
		for (const button of screen.baseElement.querySelectorAll(".nav-reveal")) {
			expect(button.getAttribute("aria-label")).toBeTruthy();
		}
	});

	it("opens the row's menu on a touch long-press, and not on a mouse press", async () => {
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a1", { exact: true })).toBeVisible();
		const rowEl = screen.baseElement.querySelector('[data-testid="session-row"]') as HTMLElement;
		const press = (pointerType: string) =>
			rowEl.dispatchEvent(
				new PointerEvent("pointerdown", { pointerType, bubbles: true, clientX: 5, clientY: 5 })
			);

		press("mouse");
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0);

		press("touch");
		await expect.element(screen.getByRole("menuitem", { name: "Rename" })).toBeVisible();
	});

	it("does not open it when the finger lifts or moves away before the hold", async () => {
		go("");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("Agent a1", { exact: true })).toBeVisible();
		const rowEl = screen.baseElement.querySelector('[data-testid="session-row"]') as HTMLElement;
		rowEl.dispatchEvent(
			new PointerEvent("pointerdown", {
				pointerType: "touch",
				bubbles: true,
				clientX: 5,
				clientY: 5,
			})
		);
		rowEl.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0);

		rowEl.dispatchEvent(
			new PointerEvent("pointerdown", {
				pointerType: "touch",
				bubbles: true,
				clientX: 5,
				clientY: 5,
			})
		);
		rowEl.dispatchEvent(
			new PointerEvent("pointermove", {
				pointerType: "touch",
				bubbles: true,
				clientX: 60,
				clientY: 5,
			})
		);
		await new Promise((resolve) => setTimeout(resolve, 650));
		expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
	});
});

describe("CodeNavTree scheduled actions", () => {
	function withSchedules(on: boolean) {
		Object.assign(livePage.data, { codeSchedulesEnabled: on });
	}

	it("has no Schedules row: it moved to the sidebar's foot, one row for both modes", async () => {
		withSchedules(true);
		go("");
		const screen = await mount();
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		expect(screen.getByTestId("tools-link").elements()).toHaveLength(0);
		withSchedules(false);
	});

	it("selects nothing on the schedules page, whatever the editor's prefill names", async () => {
		withSchedules(true);
		livePage.route = { id: "/tools/schedules" };
		livePage.url = new URL(
			"http://localhost:3000/tools/schedules?kind=agent&new=1&device=d1&ws=w1&agent=a1"
		);
		flushSync();
		const screen = await mount();
		await expect.element(screen.getByText("Agent a1")).toBeVisible();
		const row = screen.getByRole("link", { name: "Agent a1" }).element();
		expect(row.className).not.toContain("font-semibold");
		livePage.route = { id: "/code" };
		withSchedules(false);
	});

	it("opens the editor prefilled with machine, workspace and session from a session's menu", async () => {
		withSchedules(true);
		go("");
		const screen = await mount();
		await expect.element(screen.getByText("Agent a1")).toBeVisible();
		appNavigation().goto.mockClear();
		await screen.getByRole("button", { name: "Session actions" }).first().click();
		await screen.getByRole("menuitem", { name: "Schedule this…" }).click();
		expect(appNavigation().goto).toHaveBeenCalledWith(
			"/tools/schedules?kind=agent&new=1&device=d1&ws=w1&agent=a1"
		);
		withSchedules(false);
	});

	it("has no Schedule this… item when they are off", async () => {
		withSchedules(false);
		go("");
		const screen = await mount();
		await expect.element(screen.getByText("Agent a1")).toBeVisible();
		await screen.getByRole("button", { name: "Session actions" }).first().click();
		await expect.element(screen.getByRole("menuitem", { name: "Rename" })).toBeVisible();
		expect(screen.getByRole("menuitem", { name: "Schedule this…" }).elements()).toHaveLength(0);
	});

	it("marks a session a schedule started, and no other", async () => {
		AGENTS.d1 = [
			{ ...agent("a1", "w1"), title: "Nightly · 2026-10-08 09:00" },
			{ ...agent("a2", "w1"), title: "Fix the thing" },
		];
		go("");
		const screen = await mount();
		await expect.element(screen.getByText("Fix the thing")).toBeVisible();
		expect(screen.getByTestId("scheduled-badge").elements()).toHaveLength(1);
		AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")];
	});
});

describe("CodeNavTree session Permissions menu", () => {
	function rulesFor(approvals: number) {
		return {
			mode: "ask",
			rules: [{ permission: "*", pattern: "*", action: "ask", source: "cerea" }],
			savedApprovals: Array.from({ length: approvals }, (_, i) => ({
				id: `ex_${i}`,
				permission: "bash",
				patterns: ["npm test"],
				removable: true,
			})),
			ceiling: {},
		};
	}

	it("opens the dialog for the row whose menu it came from, selected or not", async () => {
		// a1 is the selection; the menu is a2's.
		apiMock.getPermissionRules.mockImplementation(async (_device: string, agentId: string) =>
			rulesFor(agentId === "a2" ? 2 : 0)
		);
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount();
		await expect.element(screen.getByText("Agent a1", { exact: true })).toBeVisible();

		await screen.getByRole("button", { name: "Session actions" }).nth(1).click();
		await screen.getByRole("menuitem", { name: "Permissions…" }).click();
		await expect.element(screen.getByRole("heading", { name: /^Permissions/ })).toBeVisible();
		await expect.element(screen.getByTestId("permissions-detail")).toBeVisible();
		// The dialog read THAT session's rules, not the selection's.
		expect(apiMock.getPermissionRules).toHaveBeenCalledWith("d1", "a2");
		expect(screen.getByTestId("permission-exception-item").elements()).toHaveLength(2);

		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await expect.element(screen.getByTestId("permissions-detail")).not.toBeInTheDocument();
	});

	it("lets the owner keep a machine's asks from the reviewer, from its settings menu (ADR 0107)", async () => {
		go("");
		const screen = await mount([device("d1"), device("d2", { neverReview: true })]);
		await expect.element(screen.getByText("Box d1")).toBeVisible();
		await screen.getByRole("button", { name: "Computer settings" }).first().click();
		const item = screen.getByRole("menuitemcheckbox", {
			name: "Never use the approval model",
		});
		await expect.element(item).toHaveAttribute("aria-checked", "false");
		await item.click();
		await vi.waitFor(() => expect(apiMock.setNeverReview).toHaveBeenCalledWith("d1", true));
	});

	it("shows an opted-out machine's choice as set", async () => {
		go("");
		const screen = await mount([device("d2", { neverReview: true })]);
		await expect.element(screen.getByText("Box d2")).toBeVisible();
		await screen.getByRole("button", { name: "Computer settings" }).click();
		await expect
			.element(
				screen.getByRole("menuitemcheckbox", {
					name: "Never use the approval model",
				})
			)
			.toHaveAttribute("aria-checked", "true");
	});

	it("opens a machine's delegate profiles from its settings menu, for that machine", async () => {
		apiMock.getDelegateProfiles.mockResolvedValue({
			default: "fast",
			profiles: [{ name: "fast", model: "gw/fast" }],
		});
		apiMock.listProviderModels.mockResolvedValue({ models: [{ id: "gw/fast", label: "Fast" }] });
		go("?device=d1&ws=w1");
		const screen = await mount([
			device("d1", {
				backends: [{ id: "opencode", version: "1", capabilities: {} }],
				machine: { capabilities: { delegateProfiles: true } },
			}),
		]);
		await expect.element(screen.getByText("alpha")).toBeVisible();
		await screen.getByRole("button", { name: "Computer settings" }).click();
		await screen.getByRole("menuitem", { name: "Profiles" }).click();
		await expect.element(screen.getByRole("heading", { name: "Delegate profiles" })).toBeVisible();
		await expect.element(screen.getByLabelText("Profile 1 name")).toHaveValue("fast");
		expect(apiMock.getDelegateProfiles).toHaveBeenCalledWith("d1");
	});

	it("folds what a phone keyboard types into a valid profile name", async () => {
		apiMock.getDelegateProfiles.mockResolvedValue({ default: null, profiles: [] });
		apiMock.listProviderModels.mockResolvedValue({ models: [{ id: "gw/fast", label: "Fast" }] });
		go("?device=d1&ws=w1");
		const screen = await mount([
			device("d1", {
				backends: [{ id: "opencode", version: "1", capabilities: {} }],
				machine: { capabilities: { delegateProfiles: true } },
			}),
		]);
		await expect.element(screen.getByText("alpha")).toBeVisible();
		await screen.getByRole("button", { name: "Computer settings" }).click();
		await screen.getByRole("menuitem", { name: "Profiles" }).click();
		await screen.getByRole("button", { name: "Add profile" }).click();
		const name = screen.getByLabelText("Profile 1 name");
		await expect.element(name).toHaveAttribute("autocapitalize", "none");
		// A suggestion's leading space and the keyboard's capital, as on Android.
		await name.fill(" Default");
		await expect.element(name).toHaveValue("default");
		await name.fill("Code Review");
		await expect.element(name).toHaveValue("code-review");
		expect(screen.getByTestId("profiles-invalid").elements()).toHaveLength(0);
	});

	it("says to update galopin in the profiles dialog of a machine without the capability", async () => {
		apiMock.getDelegateProfiles.mockReset();
		go("?device=d1&ws=w1");
		const screen = await mount([device("d1")]);
		await expect.element(screen.getByText("alpha")).toBeVisible();
		await screen.getByRole("button", { name: "Computer settings" }).click();
		await screen.getByRole("menuitem", { name: "Profiles" }).click();
		await expect
			.element(screen.getByTestId("profiles-unavailable"))
			.toMatchTextContent("update galopin on this computer");
		expect(apiMock.getDelegateProfiles).not.toHaveBeenCalled();
	});

	it("has no Permissions… item on a subagent row", async () => {
		AGENTS.d1 = [agent("a1", "w1"), { ...agent("a2", "w1"), parentId: "a1" }];
		go("?device=d1&ws=w1&agent=a1");
		const screen = await mount();
		await expect.element(screen.getByText("Agent a2")).toBeVisible();

		await screen.getByRole("button", { name: "Session actions" }).nth(1).click();
		expect(screen.getByRole("menuitem", { name: "Permissions…" }).elements()).toHaveLength(0);
		screen.unmount();

		// The ordinary session's own menu still carries it.
		AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")];
		const second = await mount();
		await expect.element(second.getByText("Agent a1", { exact: true })).toBeVisible();
		await second.getByRole("button", { name: "Session actions" }).first().click();
		await expect.element(second.getByRole("menuitem", { name: "Permissions…" })).toBeVisible();
		AGENTS.d1 = [agent("a1", "w1"), agent("a2", "w1")];
	});
});
